import XCTest
import UserNotifications
import SwiftUI
import Observation
import CoreLocation
import CryptoKit
@testable import Assistant

/// Stands in for the network so a dead pooled connection can be reproduced
/// deterministically. Each queued outcome is consumed by one request, so a test
/// says exactly what the first attempt and the retry each see.
final class StubURLProtocol: URLProtocol {
    private struct ReplacementTaskStreamFixtureCapture {
        let testCaseID: String
        var callbacksDelivered: Bool?
    }

    struct DiagnosticRequestSnapshot {
        struct ChatPost {
            let body: Data
            let authorization: String?
        }
        struct StatusGet {
            let url: URL
            let authorization: String?
        }

        let chatPostCount: Int
        let secondChatPost: ChatPost?
        let statusGetCount: Int
        let statusGets: [StatusGet]
        let statusGetsTruncated: Bool
    }

    enum Outcome {
        case failure(URLError)
        case success(status: Int, body: Data)
        case calendarConfigureAcknowledgement(status: Int, body: Data)
        /// Answers after `delay`, to stand in for a slow endpoint.
        case delayed(after: TimeInterval, status: Int, body: Data)
        case stream(body: Data)
        case taskStream(body: Data, taskId: String)
        case held(status: Int, body: Data, didHold: XCTestExpectation? = nil)
        case heldCalendarConfigureAcknowledgement(status: Int, body: Data)
        case operationCancellation(status: Int, outcome: String)
        case terminalOperationCancellation(status: Int, outcome: String, taskId: String, taskStatus: String, transitioned: Bool?)
        case delayedOperationCancellation(after: TimeInterval, status: Int, outcome: String)
        case delayedChatCancelledBeforeAdmission(after: TimeInterval)
    }

    private static let lock = NSLock()
    private static var outcomes: [Outcome] = []
    private static var pathOutcomes: [String: [Outcome]] = [:]
    private static var tokenOutcomes: [String: [Outcome]] = [:]
    private static var recordedMethods: [String] = []
    private static var recordedURLs: [URL] = []
    private static var recordedBodies: [Data] = []
    private static var recordedHeaders: [[String: String]] = []
    private static var recordedTimeouts: [TimeInterval] = []
    private static var recordedRequestTimeline: [(method: String, path: String, uptime: TimeInterval)] = []
    private static var heldResponses: [String: StubURLProtocol] = [:]
    private static var retiredHeldResponses: Set<String> = []
    private static var stoppedPaths: Set<String> = []
    private static var stoppedRequests: Set<String> = []
    private static var stopLoadingObservers: [String: [() -> Void]] = [:]
    private static var completedPaths: Set<String> = []
    private static weak var activeStream: StubURLProtocol?
    private static var streamsByOperation: [String: StubURLProtocol] = [:]
    private static var streamsByIdentity: [String: StubURLProtocol] = [:]
    private static var readyStreamIdentities: Set<String> = []
    private static var activeTestCaseID: String?
    private static var replacementTaskStreamFixtureCapture: ReplacementTaskStreamFixtureCapture?

    static func beginTestCase(_ id: String) {
        lock.withLock {
            activeTestCaseID = id
            retiredHeldResponses = []
            outcomes = []
            pathOutcomes = [:]
            tokenOutcomes = [:]
            recordedMethods = []
            recordedURLs = []
            recordedBodies = []
            recordedHeaders = []
            recordedTimeouts = []
            recordedRequestTimeline = []
            heldResponses = [:]
            stoppedPaths = []
            stoppedRequests = []
            stopLoadingObservers = [:]
            completedPaths = []
            activeStream = nil
            streamsByOperation = [:]
            streamsByIdentity = [:]
            readyStreamIdentities = []
            replacementTaskStreamFixtureCapture = nil
        }
    }

    static func endTestCase(_ id: String) {
        lock.withLock {
            if activeTestCaseID == id {
                activeTestCaseID = nil
                replacementTaskStreamFixtureCapture = nil
            }
        }
    }

    private static func testCaseID(in headers: [String: String]) -> String? {
        headers.first(where: { $0.key.caseInsensitiveCompare("x-assistant-test-case") == .orderedSame })?.value
    }

    private static func isActiveTestCase(_ id: String?) -> Bool {
        guard let id else { return false }
        return lock.withLock { activeTestCaseID == id }
    }

    static func prime(_ queued: [Outcome], paths: [String: [Outcome]] = [:], tokens: [String: [Outcome]] = [:]) {
        lock.withLock {
            outcomes = queued
            pathOutcomes = paths
            tokenOutcomes = tokens
            recordedMethods = []
            recordedURLs = []
            recordedBodies = []
            recordedHeaders = []
            recordedTimeouts = []
            recordedRequestTimeline = []
            heldResponses = [:]
            stoppedPaths = []
            stoppedRequests = []
            stopLoadingObservers = [:]
            completedPaths = []
            activeStream = nil
            streamsByOperation = [:]
            streamsByIdentity = [:]
            readyStreamIdentities = []
        }
    }

    static func appendOutcome(_ outcome: Outcome, path: String) {
        lock.withLock { pathOutcomes[path, default: []].append(outcome) }
    }

    /// Parallel startup reads must not consume each other's response bodies.
    static func primeBootstrap(_ body: Data, overview: [Outcome] = [.success(status: 401, body: Data())],
                               queued: [Outcome] = []) {
        prime(queued, paths: [
            "/api/mobile/v1/bootstrap": [.success(status: 200, body: body)],
            "/api/mobile/v1/overview": overview,
        ])
    }

    /// One entry per attempt that reached the network — the assertion that
    /// distinguishes "retried once" from "never retried" and from "retried".
    static var attempts: [String] {
        lock.withLock { recordedMethods }
    }

    static var urls: [URL] { lock.withLock { recordedURLs } }

    /// What each attempt sent. URLSession hands a protocol its body as a
    /// stream rather than as `httpBody`, so it is drained here once.
    static var bodies: [Data] { lock.withLock { recordedBodies } }
    static var headers: [[String: String]] { lock.withLock { recordedHeaders } }
    static var timeouts: [TimeInterval] { lock.withLock { recordedTimeouts } }
    /// Metadata only, captured when the stub accepts each request, before its response delay.
    static var requestTimeline: [(method: String, path: String, uptime: TimeInterval)] {
        lock.withLock { recordedRequestTimeline }
    }
    static var completedResponsePaths: Set<String> { lock.withLock { completedPaths } }
    static func isHoldingResponse(path: String) -> Bool { lock.withLock { heldResponses[path] != nil } }
    static func observeStopLoading(path: String, testCaseID: String, onStop: @escaping () -> Void) {
        let key = stopLoadingKey(path: path, testCaseID: testCaseID)
        let alreadyStopped = lock.withLock {
            if stoppedPaths.contains(key) { return true }
            stopLoadingObservers[key, default: []].append(onStop)
            return false
        }
        if alreadyStopped { onStop() }
    }

    private static func stopLoadingKey(path: String, testCaseID: String) -> String {
        "\(testCaseID)\u{0}\(path)"
    }

    static func hasStoppedRequest(method: String, url: URL, testCaseID: String) -> Bool {
        lock.withLock { stoppedRequests.contains("\(testCaseID)\u{0}\(method)\u{0}\(url.absoluteString)") }
    }

    /// Retires this owned case/path even if cancellation precedes registration.
    static func retireHeldResponse(path: String, testCaseID: String) {
        let instance = lock.withLock { () -> StubURLProtocol? in
            retiredHeldResponses.insert(stopLoadingKey(path: path, testCaseID: testCaseID))
            guard let held = heldResponses[path],
                  Self.testCaseID(in: held.request.allHTTPHeaderFields ?? [:]) == testCaseID else { return nil }
            return heldResponses.removeValue(forKey: path)
        }
        if let instance {
            instance.heldResponse = nil
            instance.client?.urlProtocol(instance, didFailWithError: URLError(.cancelled))
        }
    }

    static func releaseHeldResponse(path: String) {
        let protocolInstance = lock.withLock { heldResponses.removeValue(forKey: path) }
        protocolInstance?.releaseHeldResponse()
    }
    static var requests: [(String, URL, [String: String], Data)] {
        lock.withLock {
            (0..<recordedMethods.count).compactMap { index in
                guard index < recordedURLs.count, index < recordedHeaders.count, index < recordedBodies.count else { return nil }
                return (recordedMethods[index], recordedURLs[index], recordedHeaders[index], recordedBodies[index])
            }
        }
    }

    static func diagnosticRequestSnapshot(testCaseID: String) -> DiagnosticRequestSnapshot? {
        guard lock.try() else { return nil }
        defer { lock.unlock() }
        guard activeTestCaseID == testCaseID else { return nil }

        var chatPostCount = 0
        var secondChatPost: DiagnosticRequestSnapshot.ChatPost?
        var statusGetCount = 0
        var statusGets: [DiagnosticRequestSnapshot.StatusGet] = []
        var statusGetsTruncated = false
        for index in recordedMethods.indices {
            guard index < recordedURLs.count,
                  index < recordedBodies.count,
                  index < recordedHeaders.count,
                  Self.testCaseID(in: recordedHeaders[index]) == testCaseID else { continue }
            let method = recordedMethods[index]
            let url = recordedURLs[index]
            let headers = recordedHeaders[index]
            let authorization = headers.first {
                $0.key.caseInsensitiveCompare("authorization") == .orderedSame
            }?.value
            if method == "POST", url.path == "/api/mobile/v1/chat" {
                if chatPostCount < 2 {
                    chatPostCount += 1
                    if chatPostCount == 2 {
                        secondChatPost = .init(body: recordedBodies[index], authorization: authorization)
                    }
                }
            }
            if method == "GET", url.path == "/api/mobile/v1/chat/status" {
                statusGetCount += 1
                if statusGets.count < 8 {
                    statusGets.append(.init(url: url, authorization: authorization))
                } else {
                    statusGetsTruncated = true
                }
            }
        }
        return .init(
            chatPostCount: chatPostCount,
            secondChatPost: secondChatPost,
            statusGetCount: statusGetCount,
            statusGets: statusGets,
            statusGetsTruncated: statusGetsTruncated
        )
    }

    static func appendStream(_ body: Data, operationId: String? = nil, authorization: String? = nil) {
        let stream = lock.withLock {
            if let operationId, let authorization {
                return streamsByIdentity[streamIdentityKey(operationId: operationId, authorization: authorization)]
            }
            return operationId.flatMap { streamsByOperation[$0] } ?? activeStream
        }
        guard let stream,
              isActiveTestCase(testCaseID(in: stream.request.allHTTPHeaderFields ?? [:])) else { return }
        stream.client?.urlProtocol(stream, didLoad: body)
    }

    static func isStreamReady(operationId: String, authorization: String) -> Bool {
        let key = streamIdentityKey(operationId: operationId, authorization: authorization)
        return lock.withLock { readyStreamIdentities.contains(key) }
    }

    static func tryIsStreamReady(operationId: String, authorization: String) -> Bool? {
        let key = streamIdentityKey(operationId: operationId, authorization: authorization)
        guard lock.try() else { return nil }
        defer { lock.unlock() }
        return readyStreamIdentities.contains(key)
    }

    static func captureReplacementTaskStream(testCaseID: String) {
        guard lock.try() else { return }
        defer { lock.unlock() }
        guard activeTestCaseID == testCaseID else { return }
        replacementTaskStreamFixtureCapture = .init(testCaseID: testCaseID)
    }

    static func replacementTaskStreamCallbacksDelivered(testCaseID: String) -> Bool? {
        guard lock.try() else { return nil }
        defer { lock.unlock() }
        guard let capture = replacementTaskStreamFixtureCapture,
              capture.testCaseID == testCaseID,
              activeTestCaseID == testCaseID else { return nil }
        return capture.callbacksDelivered
    }

    static func cancelStream(operationId: String, authorization: String) {
        let key = streamIdentityKey(operationId: operationId, authorization: authorization)
        let stream = lock.withLock { streamsByIdentity[key] }
        guard let stream else { return }
        stream.client?.urlProtocol(stream, didFailWithError: URLError(.cancelled))
    }

    private static func streamIdentityKey(operationId: String, authorization: String) -> String {
        "\(authorization)\u{0}\(operationId)"
    }

    private static func rememberStream(_ stream: StubURLProtocol, requestBody: Data,
                                       headers: [String: String]) -> (identityKey: String?, accepted: Bool) {
        let object = try? JSONSerialization.jsonObject(with: requestBody) as? [String: Any]
        let operationId = object?["clientOperationId"] as? String
        let authorization = headers.first(where: { $0.key.caseInsensitiveCompare("authorization") == .orderedSame })?.value ?? ""
        let identityKey = operationId.map { streamIdentityKey(operationId: $0, authorization: authorization) }
        let accepted = lock.withLock {
            guard let requestCaseID = testCaseID(in: headers), requestCaseID == activeTestCaseID else {
                return false
            }
            activeStream = stream
            if let operationId { streamsByOperation[operationId] = stream }
            if let identityKey { streamsByIdentity[identityKey] = stream }
            return true
        }
        return (identityKey, accepted)
    }

    private static func markStreamReady(identityKey: String?, headers: [String: String]) {
        guard let identityKey else { return }
        lock.withLock {
            guard let requestCaseID = testCaseID(in: headers), requestCaseID == activeTestCaseID else { return }
            readyStreamIdentities.insert(identityKey)
        }
    }

    private static func noteReplacementTaskStreamCallbacksDelivered(
        testCaseID: String?,
        method: String?,
        path: String?,
        identityKey: String?
    ) {
        guard let testCaseID, let identityKey else { return }
        guard method == "POST",
              path == "/api/mobile/v1/chat",
              let candidate = replacementChatPostIdentityCandidate(testCaseID: testCaseID),
              let replacementBody = try? JSONSerialization.jsonObject(with: candidate.body) as? [String: Any],
              let replacementOperationID = replacementBody["clientOperationId"] as? String,
              identityKey == streamIdentityKey(
                  operationId: replacementOperationID,
                  authorization: candidate.authorization
              ),
              lock.try() else { return }
        defer { lock.unlock() }
        guard activeTestCaseID == testCaseID,
              var capture = replacementTaskStreamFixtureCapture,
              capture.testCaseID == testCaseID else { return }
        capture.callbacksDelivered = true
        replacementTaskStreamFixtureCapture = capture
    }

    private static func replacementChatPostIdentityCandidate(
        testCaseID: String
    ) -> (body: Data, authorization: String)? {
        guard lock.try() else { return nil }
        defer { lock.unlock() }
        guard activeTestCaseID == testCaseID,
              replacementTaskStreamFixtureCapture?.testCaseID == testCaseID else { return nil }
        var matchingChatPosts = 0
        var replacementPostIndex: Int?
        for index in recordedMethods.indices {
            guard index < recordedURLs.count,
                  index < recordedBodies.count,
                  index < recordedHeaders.count,
                  recordedMethods[index] == "POST",
                  recordedURLs[index].path == "/api/mobile/v1/chat",
                  Self.testCaseID(in: recordedHeaders[index]) == testCaseID else { continue }
            matchingChatPosts += 1
            if matchingChatPosts == 2 {
                replacementPostIndex = index
                break
            }
        }
        guard let replacementPostIndex,
              let authorization = recordedHeaders[replacementPostIndex].first(where: {
                  $0.key.caseInsensitiveCompare("authorization") == .orderedSame
              })?.value,
              !authorization.isEmpty else { return nil }
        return (recordedBodies[replacementPostIndex], authorization)
    }

    private static func next(for method: String, url: URL?, body: Data, headers: [String: String], timeout: TimeInterval) -> Outcome {
        lock.withLock {
            guard let requestCaseID = testCaseID(in: headers), requestCaseID == activeTestCaseID else {
                return .failure(URLError(.cancelled))
            }
            recordedMethods.append(method)
            if let url { recordedURLs.append(url) }
            recordedBodies.append(body)
            recordedHeaders.append(headers)
            recordedTimeouts.append(timeout)
            if let url {
                recordedRequestTimeline.append((method, url.path, ProcessInfo.processInfo.systemUptime))
            }
            if let authorization = headers.first(where: { $0.key.caseInsensitiveCompare("authorization") == .orderedSame })?.value,
               var queued = tokenOutcomes[authorization], !queued.isEmpty {
                let result = queued.removeFirst()
                tokenOutcomes[authorization] = queued
                return result
            }
            // A background status read must not consume a scripted reply for another task.
            if let url, url.path == "/api/mobile/v1/chat/status",
               let taskID = URLComponents(url: url, resolvingAgainstBaseURL: false)?
                   .queryItems?.first(where: { $0.name == "taskId" })?.value {
                let key = "\(url.path)?taskId=\(taskID)"
                if var queued = pathOutcomes[key], !queued.isEmpty {
                    let result = queued.removeFirst()
                    pathOutcomes[key] = queued
                    return result
                }
            }
            if let path = url?.path, var queued = pathOutcomes[path], !queued.isEmpty {
                let result = queued.removeFirst()
                pathOutcomes[path] = queued
                return result
            }
            return outcomes.isEmpty ? .success(status: 200, body: Data()) : outcomes.removeFirst()
        }
    }

    private static func body(of request: URLRequest) -> Data {
        if let body = request.httpBody { return body }
        guard let stream = request.httpBodyStream else { return Data() }
        stream.open()
        defer { stream.close() }
        var data = Data()
        var buffer = [UInt8](repeating: 0, count: 4096)
        while stream.hasBytesAvailable {
            let count = stream.read(&buffer, maxLength: buffer.count)
            guard count > 0 else { break }
            data.append(buffer, count: count)
        }
        return data
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    private let stopped = NSLock()
    private var isStopped = false
    private var heldResponse: (status: Int, body: Data)?
    private var heldResponseCorrelatesMutation = false
    private var calendarConfigureRequestBody = Data()
    override func stopLoading() {
        stopped.withLock { isStopped = true }
        guard let path = request.url?.path,
              let testCaseID = Self.testCaseID(in: request.allHTTPHeaderFields ?? [:]) else { return }
        let key = Self.stopLoadingKey(path: path, testCaseID: testCaseID)
        let observers = Self.lock.withLock { () -> [() -> Void] in
            guard Self.activeTestCaseID == testCaseID else { return [] }
            if let held = Self.heldResponses[path], held === self {
                Self.heldResponses.removeValue(forKey: path)
            }
            Self.stoppedPaths.insert(key)
            if let url = request.url {
                Self.stoppedRequests.insert("\(testCaseID)\u{0}\(request.httpMethod ?? "GET")\u{0}\(url.absoluteString)")
            }
            return Self.stopLoadingObservers.removeValue(forKey: key) ?? []
        }
        observers.forEach { $0() }
    }

    private func releaseHeldResponse() {
        guard let heldResponse else { return }
        self.heldResponse = nil
        let body = heldResponseCorrelatesMutation
            ? calendarConfigureAcknowledgementBody(heldResponse.body, requestBody: calendarConfigureRequestBody, status: heldResponse.status)
            : heldResponse.body
        heldResponseCorrelatesMutation = false
        respond(status: heldResponse.status, body: body)
    }

    private func respond(status: Int, body: Data) {
        guard Self.isActiveTestCase(Self.testCaseID(in: request.allHTTPHeaderFields ?? [:])) else {
            client?.urlProtocol(self, didFailWithError: URLError(.cancelled))
            return
        }
        let response = HTTPURLResponse(
            url: request.url!,
            statusCode: status,
            httpVersion: "HTTP/1.1",
            headerFields: ["content-type": "application/json"]
        )!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: body)
        client?.urlProtocolDidFinishLoading(self)
        if let path = request.url?.path { Self.lock.withLock { Self.completedPaths.insert(path) } }
    }

    override func startLoading() {
        let method = request.httpMethod ?? "GET"
        let requestBody = Self.body(of: request)
        calendarConfigureRequestBody = requestBody
        switch Self.next(
            for: method,
            url: request.url,
            body: requestBody,
            headers: request.allHTTPHeaderFields ?? [:],
            timeout: request.timeoutInterval
        ) {
        case let .held(status, body, didHold):
            guard let requestTestCaseID = Self.testCaseID(in: request.allHTTPHeaderFields ?? [:]),
                  Self.isActiveTestCase(requestTestCaseID),
                  let path = request.url?.path else {
                client?.urlProtocol(self, didFailWithError: URLError(.cancelled))
                return
            }
            heldResponse = (status, body)
            heldResponseCorrelatesMutation = false
            let key = Self.stopLoadingKey(path: path, testCaseID: requestTestCaseID)
            let canHold = Self.lock.withLock {
                guard Self.activeTestCaseID == requestTestCaseID, !Self.retiredHeldResponses.contains(key) else { return false }
                Self.stoppedPaths.remove(key)
                Self.heldResponses[path] = self
                return true
            }
            if canHold {
                didHold?.fulfill()
            } else {
                heldResponse = nil
                client?.urlProtocol(self, didFailWithError: URLError(.cancelled))
            }
        case let .heldCalendarConfigureAcknowledgement(status, body):
            guard let requestTestCaseID = Self.testCaseID(in: request.allHTTPHeaderFields ?? [:]),
                  Self.isActiveTestCase(requestTestCaseID),
                  let path = request.url?.path else {
                client?.urlProtocol(self, didFailWithError: URLError(.cancelled))
                return
            }
            heldResponse = (status, body)
            heldResponseCorrelatesMutation = true
            let key = Self.stopLoadingKey(path: path, testCaseID: requestTestCaseID)
            Self.lock.withLock {
                Self.stoppedPaths.remove(key)
                Self.heldResponses[path] = self
            }
        case let .failure(error):
            client?.urlProtocol(self, didFailWithError: error)
        case let .stream(body):
            guard Self.isActiveTestCase(Self.testCaseID(in: request.allHTTPHeaderFields ?? [:])) else {
                client?.urlProtocol(self, didFailWithError: URLError(.cancelled))
                return
            }
            let registration = Self.rememberStream(
                self, requestBody: requestBody, headers: request.allHTTPHeaderFields ?? [:]
            )
            guard registration.accepted else {
                client?.urlProtocol(self, didFailWithError: URLError(.cancelled))
                return
            }
            let response = HTTPURLResponse(url: request.url!, statusCode: 200,
                httpVersion: "HTTP/1.1", headerFields: ["content-type": "text/event-stream"])!
            guard let client else { return }
            client.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client.urlProtocol(self, didLoad: body)
            Self.markStreamReady(identityKey: registration.identityKey, headers: request.allHTTPHeaderFields ?? [:])
            // Remain open so the test can deliver later tokens while sending.
        case let .taskStream(body, taskId):
            guard Self.isActiveTestCase(Self.testCaseID(in: request.allHTTPHeaderFields ?? [:])) else {
                client?.urlProtocol(self, didFailWithError: URLError(.cancelled))
                return
            }
            let registration = Self.rememberStream(
                self, requestBody: requestBody, headers: request.allHTTPHeaderFields ?? [:]
            )
            guard registration.accepted else {
                client?.urlProtocol(self, didFailWithError: URLError(.cancelled))
                return
            }
            let response = HTTPURLResponse(url: request.url!, statusCode: 200,
                httpVersion: "HTTP/1.1", headerFields: [
                    "content-type": "text/event-stream", "x-async-task": taskId,
                ])!
            guard let client else { return }
            client.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client.urlProtocol(self, didLoad: body)
            Self.markStreamReady(identityKey: registration.identityKey, headers: request.allHTTPHeaderFields ?? [:])
            Self.noteReplacementTaskStreamCallbacksDelivered(
                testCaseID: Self.testCaseID(in: request.allHTTPHeaderFields ?? [:]),
                method: request.httpMethod,
                path: request.url?.path,
                identityKey: registration.identityKey
            )
        case let .operationCancellation(status, outcome):
            let sent = try? JSONSerialization.jsonObject(with: requestBody) as? [String: String]
            var body: [String: Any] = [
                "ok": status < 300,
                "outcome": outcome,
                "conversationId": sent?["conversationId"] ?? "",
                "clientOperationId": sent?["clientOperationId"] ?? "",
                "taskId": NSNull(),
            ]
            body["effectStatus"] = outcome == "cancelled_before_admission" ? "not_started" : "unknown"
            if outcome == "cancelled_before_admission" { body["transitioned"] = true }
            body["code"] = outcome == "unknown" ? "cancellation_unconfirmed" : nil
            do {
                respond(status: status, body: try JSONSerialization.data(withJSONObject: body))
            } catch {
                client?.urlProtocol(self, didFailWithError: error)
            }
        case let .terminalOperationCancellation(status, outcome, taskId, taskStatus, transitioned):
            let sent = try? JSONSerialization.jsonObject(with: requestBody) as? [String: String]
            var body: [String: Any] = [
                "ok": status < 300,
                "outcome": outcome,
                "conversationId": sent?["conversationId"] ?? "",
                "clientOperationId": sent?["clientOperationId"] ?? "",
                "taskId": taskId,
                "taskStatus": taskStatus,
                "effectStatus": "unknown",
            ]
            if let transitioned { body["transitioned"] = transitioned }
            do {
                respond(status: status, body: try JSONSerialization.data(withJSONObject: body))
            } catch {
                client?.urlProtocol(self, didFailWithError: error)
            }
        case let .delayedOperationCancellation(after, status, outcome):
            let sent = try? JSONSerialization.jsonObject(with: requestBody) as? [String: String]
            var body: [String: Any] = [
                "ok": status < 300,
                "outcome": outcome,
                "conversationId": sent?["conversationId"] ?? "",
                "clientOperationId": sent?["clientOperationId"] ?? "",
                "taskId": NSNull(),
            ]
            body["effectStatus"] = outcome == "cancelled_before_admission" ? "not_started" : "unknown"
            if outcome == "cancelled_before_admission" { body["transitioned"] = true }
            body["code"] = outcome == "unknown" ? "cancellation_unconfirmed" : nil
            let data = try! JSONSerialization.data(withJSONObject: body)
            DispatchQueue.global().asyncAfter(deadline: .now() + after) { [self] in
                guard !stopped.withLock({ isStopped }) else { return }
                respond(status: status, body: data)
            }
        case let .delayedChatCancelledBeforeAdmission(after):
            let sent = try? JSONSerialization.jsonObject(with: requestBody) as? [String: Any]
            let body = [
                "outcome": "cancelled_before_admission",
                "code": "chat_turn_cancelled_before_admission",
                "conversationId": sent?["conversationId"] as? String ?? "",
                "clientOperationId": sent?["clientOperationId"] as? String ?? "",
                "taskId": NSNull(),
                "effectStatus": "not_started",
            ] as [String: Any]
            let data = try! JSONSerialization.data(withJSONObject: body)
            DispatchQueue.global().asyncAfter(deadline: .now() + after) { [self] in
                guard !stopped.withLock({ isStopped }) else { return }
                respond(status: 409, body: data)
            }
        case let .success(status, body):
            respond(status: status, body: body)
        case let .calendarConfigureAcknowledgement(status, body):
            respond(status: status, body: calendarConfigureAcknowledgementBody(body, requestBody: requestBody, status: status))
        case let .delayed(delay, status, body):
            DispatchQueue.global().asyncAfter(deadline: .now() + delay) { [self] in
                guard !stopped.withLock({ isStopped }) else { return }
                respond(status: status, body: body)
            }
        }
    }

    /// This opt-in fixture emulates the server echoing a configure mutation ID.
    /// Ordinary responses remain byte-for-byte unchanged so malformed and
    /// mismatched acknowledgements stay testable.
    private func calendarConfigureAcknowledgementBody(_ body: Data, requestBody: Data, status: Int) -> Data {
        guard request.httpMethod == "POST", request.url?.path == "/api/mobile/v1/calendars",
              status < 300,
              let requestObject = try? JSONSerialization.jsonObject(with: requestBody) as? [String: Any],
              let mutationId = requestObject["mutationId"] as? String,
              let responseObject = try? JSONSerialization.jsonObject(with: body) as? [String: Any],
              responseObject["ok"] as? Bool == true,
              var state = responseObject["state"] as? [String: Any],
              state["mutationId"] == nil || state["mutationId"] is NSNull else { return body }
        state["mutationId"] = mutationId
        var correlated = responseObject
        correlated["state"] = state
        return (try? JSONSerialization.data(withJSONObject: correlated)) ?? body
    }
}

/// Task creation is synchronous; session invalidation follows the final task
/// delegate callback. Neither observation depends on URLProtocol queue timing.
private final class DeadlineSessionObserver: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    private let lock = NSLock()
    private var createdRequests: [URLRequest] = []
    private var finished = false
    var requests: [URLRequest] { lock.withLock { createdRequests } }
    var invalidated: Bool { lock.withLock { finished } }

    func urlSession(_ session: URLSession, didCreateTask task: URLSessionTask) {
        guard let request = task.originalRequest else { return }
        lock.withLock { createdRequests.append(request) }
    }

    func urlSession(_ session: URLSession, didBecomeInvalidWithError error: Error?) {
        lock.withLock { finished = true }
    }
}

@MainActor
private final class LocalNotificationRecorder {
    struct Entry {
        let title: String
        let body: String
        let route: AssistantRoute?
        let approvalId: String?
        let agentID: String?
        let conversationID: String?
    }

    private(set) var entries: [Entry] = []

    func schedule(
        title: String,
        body: String,
        route: AssistantRoute?,
        approvalId: String?,
        agentID: String?,
        conversationID: String?
    ) async -> Bool {
        entries.append(.init(
            title: title,
            body: body,
            route: route,
            approvalId: approvalId,
            agentID: agentID,
            conversationID: conversationID
        ))
        return true
    }
}

/// Immediate, per-model surface recorder. These calls never reach ActivityKit
/// or the system badge; their trace does not attribute an earlier OS stall.
@MainActor
private final class RecordingAppSystemSurfaces: AppSystemSurfaces {
    private let id = UUID().uuidString
    private var holdFinish: Bool
    private var finishContinuations: [Int: CheckedContinuation<Void, Never>] = [:]
    private var releasedFinishIndices = Set<Int>()
    private(set) var operations: [String] = []
    private(set) var finishCount = 0
    private(set) var finishReturnedCount = 0
    var diagnosticObserver: (@MainActor (String, AssistantThought?) -> Void)?

    init(holdFinish: Bool = false) {
        self.holdFinish = holdFinish
    }

    /// Arm only after fixture bootstrap; bootstrap itself calls finish(false).
    /// Pausing affects future calls and leaves already-held continuations intact.
    func armFinishHolding() { holdFinish = true }
    func pauseFinishHolding() { holdFinish = false }

    /// Teardown is safe after partial setup and prevents late callbacks from
    /// creating a continuation that the test has already stopped waiting for.
    func releaseAllFinishes() {
        holdFinish = false
        let continuations = Array(finishContinuations.values)
        finishContinuations.removeAll()
        for continuation in continuations { continuation.resume() }
        releasedFinishIndices.removeAll()
    }

    private func record(_ operation: String, thought: AssistantThought? = nil) {
        operations.append(operation)
        print("Notification fixture surfaces [\(id)]: \(operation); cancelled=\(Task.isCancelled)")
        diagnosticObserver?(operation, thought)
    }

    func ensure(agentName: String, thought: AssistantThought, detail: String, pendingCount: Int) async {
        record("ensure(\(pendingCount))", thought: thought)
    }

    func start(agentName: String, thought: AssistantThought, detail: String, pendingCount: Int) async {
        record("start(\(pendingCount))")
    }

    func update(thought: AssistantThought, detail: String, pendingCount: Int) async {
        record("update(\(pendingCount))", thought: thought)
    }

    func needsAttention(agentName: String, detail: String, pendingCount: Int) async {
        record("needsAttention(\(pendingCount))")
    }

    func finish(thought: AssistantThought, detail: String, succeeded: Bool) async {
        record("finish(\(succeeded))")
        guard holdFinish else { return }
        let index = finishCount
        finishCount += 1
        if releasedFinishIndices.remove(index) != nil {
            finishReturnedCount += 1
            return
        }
        await withCheckedContinuation { finishContinuations[index] = $0 }
        finishReturnedCount += 1
    }

    func releaseFinish(_ index: Int = 0) {
        if let continuation = finishContinuations.removeValue(forKey: index) {
            continuation.resume()
        } else {
            releasedFinishIndices.insert(index)
        }
    }

    func dismiss() async { record("dismiss") }
    func updateBadge(_ count: Int) async { record("updateBadge(\(count))") }
}

private actor StreamTextDeltaRecorder {
    private var values: [String] = []

    func append(_ value: String) { values.append(value) }
    func snapshot() -> [String] { values }
}

private actor StreamLifecycleRecorder {
    private var events: [String] = []

    func append(_ event: String) { events.append(event) }
    func snapshot() -> [String] { events }
}

@MainActor
private final class HeldEnsureAppSystemSurfaces: AppSystemSurfaces {
    private(set) var ensureEntered = false
    private var ensureContinuation: CheckedContinuation<Void, Never>?

    func ensure(agentName: String, thought: AssistantThought, detail: String, pendingCount: Int) async {
        ensureEntered = true
        await withCheckedContinuation { ensureContinuation = $0 }
    }

    func releaseEnsure() { ensureContinuation?.resume(); ensureContinuation = nil }
    func start(agentName: String, thought: AssistantThought, detail: String, pendingCount: Int) async {}
    func update(thought: AssistantThought, detail: String, pendingCount: Int) async {}
    func needsAttention(agentName: String, detail: String, pendingCount: Int) async {}
    func finish(thought: AssistantThought, detail: String, succeeded: Bool) async {}
    func dismiss() async {}
    func updateBadge(_ count: Int) async {}
}

final class APIClientRetryTests: XCTestCase {
    private let sessionLock = NSLock()
    private var testSessions: [URLSession] = []
    private var testCaseID = ""

    @MainActor
    private final class SecurityReviewTransportStub: SecurityReviewTransport {
        var listCalls = 0
        var decisionCalls = 0
        var listHandler: @MainActor () async throws -> [SecurityReviewItem] = { [] }
        var decisionHandler: @MainActor (SecurityReviewItem, SecurityReviewDisposition) async -> SecurityReviewDecisionResult = { _, _ in .saved }

        func list() async throws -> [SecurityReviewItem] {
            listCalls += 1
            return try await listHandler()
        }

        func decide(_ item: SecurityReviewItem, as disposition: SecurityReviewDisposition) async -> SecurityReviewDecisionResult {
            decisionCalls += 1
            return await decisionHandler(item, disposition)
        }
    }

    override func setUp() {
        super.setUp()
        testCaseID = UUID().uuidString
        StubURLProtocol.beginTestCase(testCaseID)
    }

    func testShipmentNoticeReadsTheSameSavedCardAfterSnoozeExpiryAndDone() async throws {
        let conversationId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
        let messageId = "briefing:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
        let cardId = "delivery-today:gmail:synthetic-shipment"
        let snooze = DeliveryNoticeChoice(decision: .snooze, expectedVersion: 0)
        let done = DeliveryNoticeChoice(decision: .done, expectedVersion: 1)
        let deadline = "2026-12-12T16:15:00.000Z"
        func response(_ status: String, _ version: Int, _ operation: UUID?, _ until: String? = nil) throws -> StubURLProtocol.Outcome {
            let body = try JSONSerialization.data(withJSONObject: [
                "status": status, "version": version, "operationId": operation?.uuidString as Any? ?? NSNull(),
                "snoozedUntil": until as Any? ?? NSNull(), "canSnooze": status == "active",
                "timeZone": "America/Los_Angeles"
            ])
            return .success(status: 200, body: body)
        }
        let deferred = try response("snoozed", 1, snooze.operationId, deadline)
        let settled = try response("done", 2, done.operationId)
        StubURLProtocol.prime([
            try response("active", 0, nil), deferred, deferred,
            try response("active", 1, snooze.operationId, deadline), settled, settled
        ])
        let client = makeClient()
        func load(_ choice: DeliveryNoticeChoice? = nil) async throws -> DeliveryNoticeState {
            let state = try await client.deliveryNotice(
                conversationId: conversationId, messageId: messageId, cardId: cardId, choice: choice
            )
            return try XCTUnwrap(state)
        }

        let initial = try await load()
        let snoozed = try await load(snooze)
        let reopened = try await load()
        let expired = try await load()
        let completed = try await load(done)
        let readback = try await load()
        XCTAssertEqual(initial.status, .active)
        XCTAssertEqual(snoozed.status, .snoozed)
        XCTAssertEqual(reopened.status, .snoozed)
        XCTAssertEqual(reopened.operationId, snooze.operationId)
        XCTAssertEqual(reopened.snoozedUntil, deadline)
        XCTAssertEqual(expired.status, .active)
        XCTAssertEqual(expired.version, 1)
        XCTAssertEqual(expired.operationId, snooze.operationId)
        XCTAssertEqual(expired.snoozedUntil, deadline)
        XCTAssertEqual(completed.status, .done)
        XCTAssertEqual(readback.status, .done)
        XCTAssertEqual(readback.operationId, done.operationId)
        XCTAssertEqual(readback.version, 2)

        XCTAssertEqual(StubURLProtocol.attempts, ["GET", "POST", "GET", "GET", "POST", "GET"])
        let scope = [
            URLQueryItem(name: "conversationId", value: conversationId),
            URLQueryItem(name: "messageId", value: messageId),
            URLQueryItem(name: "cardId", value: cardId)
        ]
        for url in StubURLProtocol.urls {
            XCTAssertEqual(url.path, "/api/mobile/v1/chat/delivery-notice")
            XCTAssertEqual(URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems, scope)
        }
        for (index, choice) in [(1, snooze), (4, done)] {
            let body = try XCTUnwrap(StubURLProtocol.bodies.dropFirst(index).first)
            let request = try XCTUnwrap(JSONSerialization.jsonObject(with: body) as? [String: Any])
            XCTAssertEqual(request["decision"] as? String, choice.decision.rawValue)
            XCTAssertEqual(request["expectedVersion"] as? Int, choice.expectedVersion)
            XCTAssertEqual(request["operationId"] as? String, choice.operationId.uuidString)
        }
    }

    func testContactBirthdayLostResponseChecksOnlyTheSameOperation() async throws {
        let person = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
        let date = try XCTUnwrap(ContactBirthdayDate(components: DateComponents(month: 2, day: 29)))
        let submission = ContactBirthdaySubmission(date: date, includeYear: false)
        let body = Data("""
        {"outcome":"saved","birthday":{"id":"\(submission.operationId)","contactId":"\(person)","month":2,"day":29,"year":null}}
        """.utf8)
        StubURLProtocol.prime([.failure(URLError(.networkConnectionLost)), .success(status: 200, body: body)])
        let client = makeClient()
        do {
            _ = try await client.importContactBirthday(personId: person, submission: submission, checking: false)
            XCTFail("Expected an uncertain write")
        } catch APIError.transport {}
        XCTAssertEqual(StubURLProtocol.attempts, ["POST"])
        let result = try await client.importContactBirthday(personId: person, submission: submission, checking: true)
        XCTAssertEqual(StubURLProtocol.attempts, ["POST", "GET"])
        let url = try XCTUnwrap(StubURLProtocol.urls.last)
        XCTAssertEqual(url.path, "/api/mobile/v1/memory/people/\(person)/contact-birthday")
        XCTAssertEqual(url.query, "operationId=\(submission.operationId)")
        XCTAssertTrue(StubURLProtocol.bodies.last?.isEmpty == true)
        XCTAssertTrue(result.verifies(submission, personId: person))
        XCTAssertFalse(result.verifies(submission, personId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"))
    }

    func testPersonAgendaBindsTheSamePersonAndAnchorAcrossReads() async throws {
        let id = "7a20b04c-c40f-4f4e-98fc-0130dedc4301"
        let otherId = "7a20b04c-c40f-4f4e-98fc-0130dedc4302"
        let zone = "America/Los_Angeles"
        let instant = "2026-10-28T17:00:00Z"
        let anchor = try XCTUnwrap(ISO8601DateFormatter().date(from: instant))
        func agenda(personId: String) -> Data {
            Data("""
            {"personId":"\(personId)","name":"Alex Rivera","relationship":"Sibling",
             "range":{"timeZone":"\(zone)","startDay":"2026-10-28","endDay":"2026-11-10"},
             "calendar":{"state":"complete","unresolved":false,"events":[]},
             "occasions":{"state":"complete","items":[]},"openItems":"unlinked"}
            """.utf8)
        }
        StubURLProtocol.prime([
            .success(status: 200, body: agenda(personId: id)),
            .success(status: 200, body: agenda(personId: otherId)),
        ])
        let client = makeClient()
        let original = try await client.personAgenda(id: id, anchor: anchor, timeZone: nil)
        XCTAssertEqual(original.range.endDay, "2026-11-10")
        do {
            _ = try await client.personAgenda(id: id, anchor: anchor, timeZone: original.range.timeZone)
            XCTFail("The client accepted a response for a different person")
        } catch APIError.invalidResponse {}
        XCTAssertEqual(StubURLProtocol.attempts, ["GET", "GET"])
        XCTAssertEqual(StubURLProtocol.urls.map(\.path), Array(repeating: "/api/mobile/v1/people/\(id)", count: 2))
        let query = StubURLProtocol.urls.map {
            URLComponents(url: $0, resolvingAgainstBaseURL: false)?.queryItems ?? []
        }
        XCTAssertEqual(query.map { $0.first(where: { $0.name == "anchor" })?.value }, [instant, instant])
        XCTAssertEqual(query.last?.first(where: { $0.name == "timeZone" })?.value, zone)
    }

    func testHealthPushOpensNoticingForItsOwner() throws {
        let destination = try XCTUnwrap(AssistantNotificationDestination(userInfo: [
            "route": "settings", "section": "noticing", "agentId": "owner"
        ]))
        XCTAssertEqual(destination.route, .noticing)
        XCTAssertTrue(destination.belongsTo(ownerID: "owner"))
        XCTAssertFalse(destination.belongsTo(ownerID: "another-owner"))
        XCTAssertEqual(AssistantNotificationDestination(userInfo: ["route": "settings"])?.route, .settings)
    }

    func testNoticingCanariesDistinguishSourcesFromSmsReservations() throws {
        let checks = try JSONDecoder().decode(NoticingHealth.Canaries.self, from: Data(#"""
        {
          "pulse": {"state": "fresh", "observedAt": "2026-11-18T09:00:00.000Z"},
          "googleCalendar": {"state": "configured_unverified"},
          "phoneCalendar": {"state": "incomplete", "observedAt": "2026-11-18T09:00:00Z"},
          "weather": {"state": "unavailable", "observedAt": "invalid timestamp"},
          "urgentSms": {"state": "at_limit", "attempts": 3, "limit": 3}
        }
        """#.utf8))
        XCTAssertEqual(checks.pulse.label, "Up to date")
        XCTAssertEqual(checks.googleCalendar.label, "Configured, not verified")
        XCTAssertNil(checks.googleCalendar.observationDate)
        XCTAssertEqual(checks.phoneCalendar.label, "Capture incomplete, not verified")
        let capture = try XCTUnwrap(checks.phoneCalendar.observationDate)
        XCTAssertEqual(checks.pulse.observationDate, capture)
        XCTAssertEqual(checks.weather.label, "Status unavailable")
        XCTAssertNil(checks.weather.observationDate)
        XCTAssertEqual(checks.urgentSms.label, "3 of 3 daily slots reserved")
        XCTAssertNil(checks.urgentSms.observationDate)
        let connection = try JSONDecoder().decode(NoticingHealth.Canary.self, from: Data(#"{"state":"connected"}"#.utf8))
        XCTAssertEqual(connection.label, "Connection recorded")
        XCTAssertNil(connection.observationDate)
        let missing = try JSONDecoder().decode(NoticingHealth.Canary.self, from: Data(#"{"state":"missing"}"#.utf8))
        XCTAssertEqual(missing.label, "Schedule missing")
        XCTAssertNil(missing.observationDate)
        let newState = try JSONDecoder().decode(NoticingHealth.Canary.self, from: Data(#"{"state":"future_state"}"#.utf8))
        XCTAssertEqual(newState.label, "Status unavailable")
    }

    func testNoticingHealthDecodesBriefingStatus() throws {
        let quiet = try JSONDecoder().decode(NoticingHealth.Briefing.self, from: Data(#"{"state":"quiet"}"#.utf8))
        let stale = try JSONDecoder().decode(NoticingHealth.Briefing.self, from: Data(#"{"state":"stale","recordedAt":"2026-11-18T09:00:00.000Z"}"#.utf8))
        XCTAssertEqual(quiet.label, "Checked, nothing to flag")
        XCTAssertNil(quiet.observationDate)
        XCTAssertEqual(stale.label, "Overdue")
        XCTAssertNotNil(stale.observationDate)
    }

    func testNoticingHealthReadsStageCounts() async throws {
        let body = #"{"mailReceived7d":4,"mailScored7d":3,"mailProcessed7d":1,"mailPendingOver6h7d":2,"mailAwaitingAdmissionOver6h7d":1,"momentsDelivered24h":1,"pingsHeld24h":0,"pushDevices":1,"warnings":[]}"#
        StubURLProtocol.prime([.success(status: 200, body: Data(body.utf8))])
        let health = try await makeClient().proactiveHealth()
        XCTAssertEqual(health.mailReceived7d, 4)
        XCTAssertEqual(health.mailPendingOver6h7d, 2)
        XCTAssertEqual(health.mailAwaitingAdmissionOver6h7d, 1)
        XCTAssertEqual(health.dailyBudgetHoldsLabel, "Status unavailable")
        XCTAssertNil(health.lastMailDate)
        XCTAssertEqual(StubURLProtocol.urls.first?.path, "/api/mobile/v1/proactive-health")
        XCTAssertEqual(StubURLProtocol.attempts, ["GET"])
    }

    func testNoticingHealthDecodesBudgetStatusAndLastMailTime() throws {
        let states = [
            "within_limit": "Within daily holds target",
            "at_threshold": "At 25% of daily cap",
            "above_threshold": "Over 25% of daily cap",
            "paused": "Daily spending cap is zero",
            "uncapped": "No daily cap",
            "unavailable": "Status unavailable",
            "future_state": "Status unavailable",
        ]
        for (wire, label) in states {
            let health = try JSONDecoder().decode(NoticingHealth.self, from: Data(#"""
            {
              "dailyBudgetHolds":"\#(wire)", "lastMailAt":"2026-11-18T09:00:00Z",
              "mailReceived7d":0, "mailScored7d":0, "mailProcessed7d":0, "mailPendingOver6h7d":0,
              "momentsDelivered24h":0, "pingsHeld24h":0, "pushDevices":0, "warnings":[]
            }
            """#.utf8))
            XCTAssertEqual(health.dailyBudgetHoldsLabel, label)
            XCTAssertNil(health.healthy, "An older response did not report overall health")
            XCTAssertEqual(health.lastMailDate?.timeIntervalSince1970, 1_794_992_400)
        }
    }

    override func tearDown() {
        StubURLProtocol.endTestCase(testCaseID)
        let sessions = sessionLock.withLock { () -> [URLSession] in
            defer { testSessions = [] }
            return testSessions
        }
        // Keep sessions valid: models can retain clients after a test method
        // returns. Cancel current tasks; case scoping prevents late requests from
        // touching the next test's recorder or consuming its outcomes.
        for session in sessions {
            session.getAllTasks { tasks in tasks.forEach { $0.cancel() } }
        }
        super.tearDown()
    }

    func testOwnerMemoryCorrectionTransportPreservesServerIssuedOperationAndExactBodies() async throws {
        let memoryID = "123e4567-e89b-12d3-a456-426614174001"
        let operationID = "123e4567-e89b-12d3-a456-426614174002"
        let hash = String(repeating: "a", count: 64)
        let revision = String(repeating: "b", count: 64)
        let handle = ownerMemoryCorrectionHandle(memoryID: memoryID, operationID: operationID, hash: hash, revision: revision, content: "corrected note")
        StubURLProtocol.prime([
            .success(status: 200, body: Data(#"{"version":1,"intent":"authorized","command":"correct_owner_memory","memoryId":"\#(memoryID)","operationId":"\#(operationID)","authorization":"\#(handle)","expiresAt":"2026-11-03T00:00:00.000Z"}"#.utf8)),
            .success(status: 200, body: Data(#"{"version":1,"authority":"operation_receipt","command":"correct_owner_memory","operationId":"\#(operationID)","outcome":"saved","ids":{},"revision":"r2","statusVersion":2,"requestHash":"\#(ownerMemoryCorrectionRequestHash(memoryID: memoryID, operationID: operationID, hash: hash, revision: revision, content: "corrected note"))"}"#.utf8)),
            .success(status: 202, body: Data(#"{"version":1,"authority":"unresolved","command":"correct_owner_memory","operationId":"\#(operationID)","outcome":"outcome_unknown","reason":"preparing"}"#.utf8)),
            .success(status: 200, body: Data(#"{"version":1,"authority":"operation_receipt","command":"correct_owner_memory","operationId":"\#(operationID)","outcome":"saved","ids":{},"revision":"r2","statusVersion":2,"requestHash":"\#(ownerMemoryCorrectionRequestHash(memoryID: memoryID, operationID: operationID, hash: hash, revision: revision, content: "corrected note"))"}"#.utf8)),
        ])
        let client = makeClient(token: "bearer-token")
        let authorized = try await client.authorizeOwnerMemoryCorrection(
            memoryID: memoryID, expectedContentHash: hash,
            expectedMemoryRevision: revision, content: "  corrected note  "
        )
        XCTAssertEqual(authorized.operationId, operationID)
        let operation = try client.makeOwnerMemoryCorrectionOperation(
            memoryID: memoryID, authorization: authorized
        )
        guard case let .replied(applied) = await client.applyOwnerMemoryCorrection(operation) else {
            return XCTFail("Apply should return the server's typed receipt")
        }
        XCTAssertEqual(applied.outcome, "saved")
        XCTAssertTrue(applied.isTerminal)
        let status = try await client.ownerMemoryCorrectionStatus(operation)
        XCTAssertTrue(status.isUnresolved)
        let terminalStatus = try await client.ownerMemoryCorrectionStatus(operation)
        XCTAssertTrue(terminalStatus.isTerminal)
        XCTAssertEqual(StubURLProtocol.attempts, ["POST", "POST", "GET", "GET"])
        let requests = StubURLProtocol.requests
        XCTAssertEqual(requests.map { $0.1.path }, [
            "/api/mobile/v1/memory/\(memoryID)/correction/authorize",
            "/api/mobile/v1/memory/\(memoryID)/correction/\(operationID)/apply",
            "/api/mobile/v1/memory/\(memoryID)/correction/\(operationID)/status",
            "/api/mobile/v1/memory/\(memoryID)/correction/\(operationID)/status",
        ])
        let authorizeHeaders = Dictionary(uniqueKeysWithValues: requests[0].2.map { ($0.key.lowercased(), $0.value) })
        let applyHeaders = Dictionary(uniqueKeysWithValues: requests[1].2.map { ($0.key.lowercased(), $0.value) })
        XCTAssertEqual(authorizeHeaders["authorization"], "Bearer bearer-token")
        XCTAssertEqual(applyHeaders["x-owner-memory-correction-authorization"], handle)
        let authorizeBody = try XCTUnwrap(JSONSerialization.jsonObject(with: requests[0].3) as? [String: Any])
        XCTAssertEqual(authorizeBody["version"] as? Int, 1)
        XCTAssertEqual(authorizeBody["intent"] as? String, "authorize")
        XCTAssertEqual(authorizeBody["expectedContentHash"] as? String, hash)
        XCTAssertEqual(authorizeBody["expectedMemoryRevision"] as? String, revision)
        XCTAssertEqual(authorizeBody["content"] as? String, "corrected note")
        let applyBody = try XCTUnwrap(JSONSerialization.jsonObject(with: requests[1].3) as? [String: Any])
        XCTAssertEqual(applyBody["operationId"] as? String, operationID)
        XCTAssertEqual(applyBody["memoryId"] as? String, memoryID)
        XCTAssertEqual(applyBody["expectedContentHash"] as? String, hash)
        XCTAssertEqual(applyBody["expectedMemoryRevision"] as? String, revision)
        XCTAssertEqual(applyBody["content"] as? String, "corrected note")
    }

    func testOwnerMemoryCorrectionApplyTransportLossIsUncertainAndNeverRetried() async throws {
        let memoryID = "123e4567-e89b-12d3-a456-426614174003"
        let operationID = "123e4567-e89b-12d3-a456-426614174004"
        let authorization = makeOwnerMemoryCorrectionAuthorization(memoryID: memoryID, operationID: operationID,
            hash: String(repeating: "c", count: 64), revision: String(repeating: "d", count: 64), content: "new note")
        let operation = try makeClient().makeOwnerMemoryCorrectionOperation(
            memoryID: memoryID, authorization: authorization
        )
        StubURLProtocol.prime([.failure(URLError(.networkConnectionLost))])
        let client = makeClient()
        guard case let .uncertain(retained) = await client.applyOwnerMemoryCorrection(operation) else {
            return XCTFail("Transport loss must preserve an uncertain operation")
        }
        XCTAssertEqual(retained, operation)
        XCTAssertEqual(StubURLProtocol.attempts, ["POST"])
        XCTAssertEqual(StubURLProtocol.urls.first?.path, "/api/mobile/v1/memory/\(memoryID)/correction/\(operationID)/apply")
    }

    func testOwnerMemoryCorrectionCallerCancellationReturnsTheSameOperation() async throws {
        let memoryID = "123e4567-e89b-12d3-a456-426614174005"
        let operationID = "123e4567-e89b-12d3-a456-426614174006"
        let path = "/api/mobile/v1/memory/\(memoryID)/correction/\(operationID)/apply"
        let authorization = makeOwnerMemoryCorrectionAuthorization(memoryID: memoryID, operationID: operationID,
            hash: String(repeating: "e", count: 64), revision: String(repeating: "f", count: 64), content: "new note")
        let client = makeClient()
        let operation = try client.makeOwnerMemoryCorrectionOperation(
            memoryID: memoryID, authorization: authorization
        )
        StubURLProtocol.prime([.held(status: 200, body: Data(#"{"version":1,"authority":"operation_receipt","command":"correct_owner_memory","operationId":"123e4567-e89b-12d3-a456-426614174006","outcome":"saved"}"#.utf8))])
        let stopped = expectation(description: "Cancelled apply stops its transport")
        StubURLProtocol.observeStopLoading(path: path, testCaseID: testCaseID) { stopped.fulfill() }
        let task = Task { await client.applyOwnerMemoryCorrection(operation) }
        let deadline = ContinuousClock.now + .seconds(2)
        while !StubURLProtocol.isHoldingResponse(path: path), ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(10))
        }
        XCTAssertTrue(StubURLProtocol.isHoldingResponse(path: path))
        task.cancel()
        guard case let .cancelled(retained) = await task.value else {
            return XCTFail("Cancellation must return the original operation for an explicit status read")
        }
        XCTAssertEqual(retained, operation)
        await fulfillment(of: [stopped], timeout: 2)
        XCTAssertEqual(StubURLProtocol.attempts, ["POST"])
    }

    func testOwnerMemoryCorrectionReplyMustMatchCommandAndOriginalOperationIdentity() async throws {
        let memoryID = "123e4567-e89b-12d3-a456-426614174007"
        let operationIDs = [
            "123e4567-e89b-12d3-a456-426614174008",
            "123e4567-e89b-12d3-a456-426614174009",
            "123e4567-e89b-12d3-a456-426614174010",
            "123e4567-e89b-12d3-a456-426614174011",
        ]
        let replies = [
            #"{"version":1,"authority":"operation_receipt","operationId":"123e4567-e89b-12d3-a456-426614174008","outcome":"saved"}"#,
            #"{"version":1,"authority":"operation_receipt","command":"other_command","operationId":"123e4567-e89b-12d3-a456-426614174009","outcome":"saved"}"#,
            #"{"version":1,"authority":"operation_receipt","command":"correct_owner_memory","outcome":"saved"}"#,
            #"{"version":1,"authority":"operation_receipt","command":"correct_owner_memory","operationId":"123e4567-e89b-12d3-a456-426614174099","outcome":"saved"}"#,
        ]
        StubURLProtocol.prime(replies.map { .success(status: 200, body: Data($0.utf8)) })
        let client = makeClient()
        for operationID in operationIDs {
            let auth = makeOwnerMemoryCorrectionAuthorization(memoryID: memoryID, operationID: operationID,
                hash: String(repeating: "a", count: 64), revision: String(repeating: "b", count: 64), content: "note")
            let operation = try client.makeOwnerMemoryCorrectionOperation(
                memoryID: memoryID, authorization: auth
            )
            guard case let .uncertain(retained) = await client.applyOwnerMemoryCorrection(operation) else {
                return XCTFail("Unbound apply replies must stay uncertain")
            }
            XCTAssertEqual(retained, operation)
        }
        XCTAssertEqual(StubURLProtocol.attempts, ["POST", "POST", "POST", "POST"])

        let statusReplies = [
            #"{"version":1,"authority":"operation_receipt","operationId":"123e4567-e89b-12d3-a456-426614174008","outcome":"saved"}"#,
            #"{"version":1,"authority":"operation_receipt","command":"other_command","operationId":"123e4567-e89b-12d3-a456-426614174009","outcome":"saved"}"#,
            #"{"version":1,"authority":"operation_receipt","command":"correct_owner_memory","outcome":"saved"}"#,
            #"{"version":1,"authority":"operation_receipt","command":"correct_owner_memory","operationId":"123e4567-e89b-12d3-a456-426614174099","outcome":"saved"}"#,
        ]
        StubURLProtocol.prime(statusReplies.map { .success(status: 200, body: Data($0.utf8)) })
        for operationID in operationIDs {
            let auth = makeOwnerMemoryCorrectionAuthorization(memoryID: memoryID, operationID: operationID,
                hash: String(repeating: "a", count: 64), revision: String(repeating: "b", count: 64), content: "note")
            let operation = try client.makeOwnerMemoryCorrectionOperation(
                memoryID: memoryID, authorization: auth
            )
            do {
                _ = try await client.ownerMemoryCorrectionStatus(operation)
                XCTFail("Status must reject any reply not bound to the original operation")
            } catch let error as APIError {
                XCTAssertEqual(error.localizedDescription, APIError.invalidResponse.localizedDescription)
            }
        }
        XCTAssertEqual(StubURLProtocol.attempts, ["GET", "GET", "GET", "GET"])
    }

    func testOwnerMemoryCorrectionStatusRejectsUnboundRepliesAndMalformedOperationTuplesWithoutSending() async throws {
        let memoryID = "123e4567-e89b-12d3-a456-426614174012"
        let operationID = "123e4567-e89b-12d3-a456-426614174013"
        let authorization = makeOwnerMemoryCorrectionAuthorization(memoryID: memoryID, operationID: operationID,
            hash: String(repeating: "c", count: 64), revision: String(repeating: "d", count: 64), content: "note")
        let client = makeClient()
        XCTAssertThrowsError(try client.makeOwnerMemoryCorrectionOperation(
            memoryID: "123e4567-e89b-12d3-a456-426614174014",
            authorization: authorization
        ))
        let valid = try client.makeOwnerMemoryCorrectionOperation(
            memoryID: memoryID, authorization: authorization
        )
        let mismatchedRequest = OwnerMemoryCorrectionApplyRequest(
            memoryId: "123e4567-e89b-12d3-a456-426614174014",
            operationId: authorization.operationId,
            expectedContentHash: authorization.expectedContentHash,
            expectedMemoryRevision: authorization.expectedMemoryRevision,
            content: authorization.content
        )
        let malformed = OwnerMemoryCorrectionOperation(
            memoryId: memoryID, authorization: authorization, request: mismatchedRequest,
            requestHash: valid.requestHash
        )
        StubURLProtocol.prime([])
        guard case .uncertain = await client.applyOwnerMemoryCorrection(malformed) else {
            return XCTFail("A local operation mismatch must remain uncertain without sending")
        }
        do {
            _ = try await client.ownerMemoryCorrectionStatus(malformed)
            XCTFail("A local operation mismatch must reject status without sending")
        } catch let error as APIError {
            XCTAssertEqual(error.localizedDescription, APIError.invalidResponse.localizedDescription)
        }
        XCTAssertTrue(StubURLProtocol.attempts.isEmpty)
    }

    func testOwnerMemoryCorrectionApplyRejectsServerAuthorityStatusAndHashContradictions() async throws {
        let memoryID = "123e4567-e89b-12d3-a456-426614174015"
        let operationIDs = [
            "123e4567-e89b-12d3-a456-426614174016",
            "123e4567-e89b-12d3-a456-426614174017",
            "123e4567-e89b-12d3-a456-426614174018",
            "123e4567-e89b-12d3-a456-426614174019",
        ]
        let hash = String(repeating: "a", count: 64)
        let revision = String(repeating: "b", count: 64)
        let statuses = [200, 409, 500, 200]
        let bodies: [[String: Any]] = [
            ["version": 1, "authority": "operation_receipt", "command": "correct_owner_memory", "operationId": operationIDs[0], "outcome": "outcome_unknown", "requestHash": ownerMemoryCorrectionRequestHash(memoryID: memoryID, operationID: operationIDs[0], hash: hash, revision: revision, content: "note")],
            ["version": 1, "authority": "request_rejection", "command": "correct_owner_memory", "operationId": operationIDs[1], "outcome": "conflict", "originalOperationTerminal": true, "reason": "bad-shape"],
            ["version": 1, "authority": "operation_receipt", "command": "correct_owner_memory", "operationId": operationIDs[2], "outcome": "saved", "ids": [:], "revision": "r2", "statusVersion": 1, "requestHash": ownerMemoryCorrectionRequestHash(memoryID: memoryID, operationID: operationIDs[2], hash: hash, revision: revision, content: "note")],
            ["version": 1, "authority": "operation_receipt", "command": "correct_owner_memory", "operationId": operationIDs[3], "outcome": "saved", "requestHash": String(repeating: "0", count: 64)],
        ]
        StubURLProtocol.prime(zip(statuses, bodies).map { status, body in
            .success(status: status, body: try! JSONSerialization.data(withJSONObject: body))
        })
        let client = makeClient()
        for operationID in operationIDs {
            let authorization = makeOwnerMemoryCorrectionAuthorization(
                memoryID: memoryID, operationID: operationID,
                hash: hash, revision: revision, content: "note"
            )
            let operation = try client.makeOwnerMemoryCorrectionOperation(memoryID: memoryID, authorization: authorization)
            guard case let .uncertain(retained) = await client.applyOwnerMemoryCorrection(operation) else {
                return XCTFail("Contradictory authority/status/hash replies must stay uncertain")
            }
            XCTAssertEqual(retained, operation)
        }
        XCTAssertEqual(StubURLProtocol.attempts, ["POST", "POST", "POST", "POST"])

        StubURLProtocol.prime(zip(statuses, bodies).map { status, body in
            .success(status: status, body: try! JSONSerialization.data(withJSONObject: body))
        })
        for operationID in operationIDs {
            let authorization = makeOwnerMemoryCorrectionAuthorization(
                memoryID: memoryID, operationID: operationID,
                hash: hash, revision: revision, content: "note"
            )
            let operation = try client.makeOwnerMemoryCorrectionOperation(memoryID: memoryID, authorization: authorization)
            do {
                _ = try await client.ownerMemoryCorrectionStatus(operation)
                XCTFail("Contradictory status replies must not be exposed as terminal")
            } catch is APIError {
                // Invalid status bodies and HTTP failures leave the original operation unresolved.
            }
        }
        XCTAssertEqual(StubURLProtocol.attempts, ["GET", "GET", "GET", "GET"])
    }

    func testOwnerReplyDeliveryUsesTheSameStableClientIdentityAsTheChatRequest() async throws {
        let clientID = "33333333-3333-4333-8333-333333333333"
        StubURLProtocol.prime([
            .taskStream(body: Data("data: [DONE]\n\n".utf8), taskId: "task-1"),
            .success(status: 200, body: Data(#"{"ok":true}"#.utf8)),
        ])
        let client = makeClient(clientID: clientID)
        _ = try await client.sendMessage(
            conversationId: "11111111-1111-4111-8111-111111111111",
            text: "Hello",
            clientOperationId: "22222222-2222-4222-8222-222222222222",
            autonomous: false,
            onDelta: { _ in },
            onCue: { _ in }
        )
        try await client.acknowledgeMessageDelivery(
            conversationId: "11111111-1111-4111-8111-111111111111",
            messageId: "44444444-4444-4444-8444-444444444444"
        )

        XCTAssertEqual(StubURLProtocol.urls.map(\.path), [
            "/api/mobile/v1/chat",
            "/api/mobile/v1/chats/11111111-1111-4111-8111-111111111111/messages/44444444-4444-4444-8444-444444444444",
        ])
        let chatBody = try XCTUnwrap(StubURLProtocol.bodies.first)
        let chatHeaders = try XCTUnwrap(StubURLProtocol.headers.first)
        XCTAssertEqual(chatHeaders.first { $0.key.caseInsensitiveCompare("X-Assistant-Estimated-Cost-Approval") == .orderedSame }?.value, "v1")
        let chat = try XCTUnwrap(JSONSerialization.jsonObject(with: chatBody) as? [String: Any])
        XCTAssertEqual(chat["clientId"] as? String, clientID)
        let deliveryBody = try XCTUnwrap(StubURLProtocol.bodies.last)
        let delivery = try XCTUnwrap(JSONSerialization.jsonObject(with: deliveryBody) as? [String: String])
        XCTAssertEqual(delivery, ["action": "delivered", "clientId": clientID])
    }

    func testSecurityReviewListUsesOneBoundedAuthenticatedAttempt() async throws {
        let body = Data(#"{"items":[{"incidentId":"a2f7d86c-29ce-5c48-9d57-7fd5b2fd4ba1","revision":3,"confidence":"high","disposition":"unreviewed","category":"new_device","importance":7,"subject":"New sign-in","fromName":"Provider","observedAt":"2026-10-11T18:00:00Z","materialChangeReason":"A new device was reported.","evidence":{"eventType":"login","evidenceQuote":"A sign-in needs review."}}]}"#.utf8)
        StubURLProtocol.prime([.success(status: 200, body: body)])

        let items = try await makeClient().securityReviews()

        XCTAssertEqual(items.count, 1)
        XCTAssertEqual(items.first?.revision, 3)
        XCTAssertEqual(items.first?.readableCategory, "New Device")
        XCTAssertEqual(StubURLProtocol.attempts, ["GET"])
        let url = try XCTUnwrap(StubURLProtocol.urls.first)
        XCTAssertEqual(url.path, "/api/mobile/v1/security-reviews")
        XCTAssertEqual(URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems, [URLQueryItem(name: "limit", value: "50")])
        XCTAssertEqual(StubURLProtocol.timeouts, [12])
        XCTAssertEqual(
            StubURLProtocol.headers.first?.first { $0.key.caseInsensitiveCompare("authorization") == .orderedSame }?.value,
            "Bearer t"
        )
    }

    func testSecurityReviewListDoesNotRetryTransportFailure() async {
        StubURLProtocol.prime([
            .failure(URLError(.timedOut)),
            .success(status: 200, body: Data(#"{"items":[]}"#.utf8)),
        ])

        do {
            _ = try await makeClient().securityReviews()
            XCTFail("A single failed review read must be reported rather than retried.")
        } catch {
            XCTAssertEqual(StubURLProtocol.attempts, ["GET"])
            XCTAssertEqual(StubURLProtocol.timeouts, [12])
        }
    }

    func testSecurityReviewRequestsEnforceAbsoluteDeadlineAndCancelHeldTransport() async throws {
        let (client, session) = makeClient(requestScopeID: testCaseID, securityReviewDeadline: 0.2)
        let getPath = "/api/mobile/v1/security-reviews"
        StubURLProtocol.prime([.held(status: 200, body: Data(#"{"items":[]}"#.utf8))])
        let getStopped = expectation(description: "Deadline cancels the held GET transport")
        StubURLProtocol.observeStopLoading(path: getPath, testCaseID: testCaseID) {
            getStopped.fulfill()
        }

        do {
            _ = try await client.securityReviews()
            XCTFail("A held response must not exceed the absolute deadline.")
        } catch let APIError.transport(error) {
            XCTAssertEqual(error.code, .timedOut)
        } catch {
            XCTFail("Expected a deadline transport error, got \(error).")
        }

        XCTAssertEqual(StubURLProtocol.attempts, ["GET"])
        XCTAssertEqual(StubURLProtocol.timeouts, [12])
        await fulfillment(of: [getStopped], timeout: 2)
        XCTAssertFalse(StubURLProtocol.isHoldingResponse(path: getPath))
        let getDrained = await cancelAndDrain(session)
        XCTAssertTrue(getDrained)

        let (postClient, postSession) = makeClient(requestScopeID: testCaseID, securityReviewDeadline: 0.2)
        let postPath = "/api/mobile/v1/security-reviews/a2f7d86c-29ce-5c48-9d57-7fd5b2fd4ba1"
        StubURLProtocol.prime([.held(status: 200, body: Data(#"{"ok":true}"#.utf8))])
        let postStopped = expectation(description: "Deadline cancels the held POST transport")
        StubURLProtocol.observeStopLoading(path: postPath, testCaseID: testCaseID) {
            postStopped.fulfill()
        }
        let outcome = await postClient.decideSecurityReview(
            incidentId: "a2f7d86c-29ce-5c48-9d57-7fd5b2fd4ba1",
            expectedRevision: 5,
            disposition: .dismissed
        )
        XCTAssertEqual(outcome, .uncertain)
        XCTAssertEqual(StubURLProtocol.attempts, ["POST"])
        XCTAssertEqual(StubURLProtocol.timeouts, [12])
        await fulfillment(of: [postStopped], timeout: 2)
        XCTAssertFalse(StubURLProtocol.isHoldingResponse(path: postPath))
        let postDrained = await cancelAndDrain(postSession)
        XCTAssertTrue(postDrained)
    }

    func testSecurityReviewParentCancellationCancelsHeldTransport() async throws {
        let (client, session) = makeClient(requestScopeID: testCaseID, securityReviewDeadline: 12)
        let path = "/api/mobile/v1/security-reviews"
        StubURLProtocol.prime([.held(status: 200, body: Data(#"{"items":[]}"#.utf8))])
        let transportStopped = expectation(description: "Parent cancellation stops the held transport")
        StubURLProtocol.observeStopLoading(path: path, testCaseID: testCaseID) {
            transportStopped.fulfill()
        }
        let request = Task { try await client.securityReviews() }

        let deadline = ContinuousClock.now + .seconds(2)
        while !StubURLProtocol.isHoldingResponse(path: path), ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(10))
        }
        XCTAssertTrue(StubURLProtocol.isHoldingResponse(path: path), "The request should reach its held response before cancellation.")
        request.cancel()

        do {
            _ = try await request.value
            XCTFail("Cancelling the parent operation must cancel its held network request.")
        } catch {
            XCTAssertEqual(StubURLProtocol.attempts, ["GET"])
        }
        await fulfillment(of: [transportStopped], timeout: 2)
        XCTAssertFalse(StubURLProtocol.isHoldingResponse(path: path))
        XCTAssertEqual(StubURLProtocol.timeouts, [12])
        let drained = await cancelAndDrain(session)
        XCTAssertTrue(drained)
    }

    func testSecurityReviewListRejectsDuplicateAndMalformedRows() async throws {
        let duplicate = #"{"items":[{"incidentId":"a2f7d86c-29ce-5c48-9d57-7fd5b2fd4ba1","revision":3,"confidence":"high","disposition":"unreviewed","category":"login","importance":7,"subject":"One","observedAt":"2026-10-11T18:00:00Z"},{"incidentId":"a2f7d86c-29ce-5c48-9d57-7fd5b2fd4ba1","revision":4,"confidence":"high","disposition":"unreviewed","category":"login","importance":7,"subject":"Two","observedAt":"2026-10-11T18:00:00Z"}]}"#
        StubURLProtocol.prime([.success(status: 200, body: Data(duplicate.utf8))])
        do {
            _ = try await makeClient().securityReviews()
            XCTFail("Duplicate incident identities must fail closed.")
        } catch {
            XCTAssertEqual(StubURLProtocol.attempts, ["GET"])
        }

        StubURLProtocol.prime([.success(status: 200, body: Data(#"{"items":[{"incidentId":"not-an-id","revision":0,"confidence":"","disposition":"unreviewed","category":"login","importance":99,"subject":" ","observedAt":"invalid"}]}"#.utf8))])
        do {
            _ = try await makeClient().securityReviews()
            XCTFail("Malformed review fields must fail closed.")
        } catch {
            XCTAssertEqual(StubURLProtocol.attempts, ["GET"])
        }

        let supplementaryCharactersOverUtf16Bound = String(repeating: "😀", count: 41)
        let oversizedUtf16 = try JSONSerialization.data(withJSONObject: ["items": [[
            "incidentId": "a2f7d86c-29ce-5c48-9d57-7fd5b2fd4ba1",
            "revision": 3,
            "confidence": supplementaryCharactersOverUtf16Bound,
            "disposition": "unreviewed",
            "category": "login",
            "importance": 7,
            "subject": "A bounded UTF-16 value",
            "observedAt": "2026-10-11T18:00:00Z",
        ]]])
        StubURLProtocol.prime([.success(status: 200, body: oversizedUtf16)])
        do {
            _ = try await makeClient().securityReviews()
            XCTFail("A supplementary character counts as two UTF-16 code units for server parity.")
        } catch {
            XCTAssertEqual(StubURLProtocol.attempts, ["GET"])
        }

        let tooMany = (0..<51).map { index in
            [
                "incidentId": String(format: "a2f7d86c-29ce-5c48-9d57-%012x", index),
                "revision": index + 1,
                "confidence": "high",
                "disposition": "unreviewed",
                "category": "login",
                "importance": 5,
                "subject": "Review \(index)",
                "observedAt": "2026-10-11T18:00:00Z",
            ] as [String: Any]
        }
        let oversizedBody = try JSONSerialization.data(withJSONObject: ["items": tooMany])
        StubURLProtocol.prime([.success(status: 200, body: oversizedBody)])
        do {
            _ = try await makeClient().securityReviews()
            XCTFail("The native client must preserve the server's 50-item bound.")
        } catch {
            XCTAssertEqual(StubURLProtocol.attempts, ["GET"])
            XCTAssertEqual(StubURLProtocol.timeouts, [12])
        }
    }

    func testSecurityReviewDecisionUsesFixedReasonAndDoesNotRetry() async throws {
        let incidentID = "a2f7d86c-29ce-5c48-9d57-7fd5b2fd4ba1"
        StubURLProtocol.prime([.success(status: 200, body: Data(#"{"ok":true}"#.utf8))])

        let result = await makeClient().decideSecurityReview(incidentId: incidentID, expectedRevision: 5, disposition: .expected)

        XCTAssertEqual(result, .saved)
        XCTAssertEqual(StubURLProtocol.attempts, ["POST"])
        XCTAssertEqual(StubURLProtocol.timeouts, [12])
        let url = try XCTUnwrap(StubURLProtocol.urls.first)
        XCTAssertEqual(url.path, "/api/mobile/v1/security-reviews/\(incidentID)")
        let bodyData = try XCTUnwrap(StubURLProtocol.bodies.first)
        let body = try XCTUnwrap(JSONSerialization.jsonObject(with: bodyData) as? [String: Any])
        XCTAssertEqual(body["expectedRevision"] as? Int, 5)
        XCTAssertEqual(body["disposition"] as? String, "expected")
        XCTAssertEqual(body["reason"] as? String, "Owner marked this activity as expected.")

        StubURLProtocol.prime([.success(status: 409, body: Data(#"{"error":"stale"}"#.utf8))])
        let stale = await makeClient().decideSecurityReview(incidentId: incidentID, expectedRevision: 5, disposition: .dismissed)
        XCTAssertEqual(stale, .stale)
        XCTAssertEqual(StubURLProtocol.attempts, ["POST"])

        StubURLProtocol.prime([.failure(URLError(.timedOut)), .success(status: 200, body: Data(#"{"ok":true}"#.utf8))])
        let uncertain = await makeClient().decideSecurityReview(incidentId: incidentID, expectedRevision: 5, disposition: .expected)
        XCTAssertEqual(uncertain, .uncertain)
        XCTAssertEqual(StubURLProtocol.attempts, ["POST"])

        StubURLProtocol.prime([])
        let invalid = await makeClient().decideSecurityReview(incidentId: incidentID, expectedRevision: 5, disposition: .unreviewed)
        XCTAssertEqual(invalid, .uncertain)
        XCTAssertTrue(StubURLProtocol.attempts.isEmpty)
    }

    @MainActor
    func testSecurityReviewStaleDecisionReconcilesOnceWithoutOptimisticRemoval() async throws {
        let item = try securityReviewItem()
        let transport = SecurityReviewTransportStub()
        transport.listHandler = { [item] }
        transport.decisionHandler = { _, _ in .stale }
        let client = makeClient()
        let controller = SecurityReviewController(
            context: SecurityReviewRequestContext(ownerID: "owner-a", connectionVersion: 1, client: client),
            connectionIsCurrent: { true },
            transport: transport
        )
        await controller.refresh()

        await controller.decide(item, as: .dismissed)

        XCTAssertEqual(transport.decisionCalls, 1)
        XCTAssertEqual(transport.listCalls, 2)
        XCTAssertEqual(controller.items, [item])
        XCTAssertEqual(controller.message, "This review changed. The latest version is loaded.")
        XCTAssertNil(controller.pendingIncidentID)
    }

    @MainActor
    func testSecurityReviewUncertainDecisionReconcilesOnceAndNeverRetriesPost() async throws {
        let item = try securityReviewItem()
        let transport = SecurityReviewTransportStub()
        transport.listHandler = { [item] }
        transport.decisionHandler = { _, _ in .uncertain }
        let controller = SecurityReviewController(
            context: SecurityReviewRequestContext(ownerID: "owner-a", connectionVersion: 1, client: makeClient()),
            connectionIsCurrent: { true },
            transport: transport
        )
        await controller.refresh()

        await controller.decide(item, as: .expected)

        XCTAssertEqual(transport.decisionCalls, 1)
        XCTAssertEqual(transport.listCalls, 2)
        XCTAssertEqual(controller.items, [item])
        XCTAssertTrue(controller.message.contains("decision response was unclear"))
    }

    @MainActor
    func testSecurityReviewKeepsPriorRowsWhenPostDecisionRefreshFails() async throws {
        let item = try securityReviewItem()
        let transport = SecurityReviewTransportStub()
        var listCalls = 0
        transport.listHandler = {
            listCalls += 1
            if listCalls == 1 { return [item] }
            throw APIError.invalidResponse
        }
        transport.decisionHandler = { _, _ in .saved }
        let controller = SecurityReviewController(
            context: SecurityReviewRequestContext(ownerID: "owner-a", connectionVersion: 1, client: makeClient()),
            connectionIsCurrent: { true },
            transport: transport
        )
        await controller.refresh()

        await controller.decide(item, as: .expected)

        XCTAssertEqual(transport.decisionCalls, 1)
        XCTAssertEqual(transport.listCalls, 2)
        XCTAssertEqual(controller.items, [item])
        XCTAssertTrue(controller.staleList)
        XCTAssertTrue(controller.message.contains("Decision saved."))
        XCTAssertNil(controller.pendingIncidentID)
    }

    @MainActor
    func testSecurityReviewDoesNotShowEmptyAfterInitialEmptyRefreshFails() async throws {
        let transport = SecurityReviewTransportStub()
        var listCalls = 0
        transport.listHandler = {
            listCalls += 1
            if listCalls == 1 { return [] }
            throw APIError.invalidResponse
        }
        let controller = SecurityReviewController(
            context: SecurityReviewRequestContext(ownerID: "owner-a", connectionVersion: 1, client: makeClient()),
            connectionIsCurrent: { true },
            transport: transport
        )
        await controller.refresh()
        XCTAssertEqual(controller.loadState, .ready)
        XCTAssertTrue(controller.items.isEmpty)

        await controller.refresh()

        XCTAssertEqual(controller.loadState, .ready)
        XCTAssertTrue(controller.items.isEmpty)
        XCTAssertTrue(controller.staleList)
        XCTAssertTrue(controller.message.contains("could not be refreshed"))
        XCTAssertEqual(transport.listCalls, 2)
    }

    @MainActor
    func testSecurityReviewDecisionIsBlockedDuringRefreshAndForStaleRows() async throws {
        let item = try securityReviewItem()
        let transport = SecurityReviewTransportStub()
        var listCalls = 0
        var releaseList: (@MainActor () -> Void)?
        transport.listHandler = {
            listCalls += 1
            if listCalls == 1 { return [item] }
            return await withCheckedContinuation { continuation in
                releaseList = { continuation.resume(returning: [item]) }
            }
        }
        let controller = SecurityReviewController(
            context: SecurityReviewRequestContext(ownerID: "owner-a", connectionVersion: 1, client: makeClient()),
            connectionIsCurrent: { true },
            transport: transport
        )
        await controller.refresh()
        await controller.decide(item, as: .unreviewed)
        XCTAssertEqual(transport.decisionCalls, 0)
        let refreshing = Task { await controller.refresh() }
        for _ in 0..<50 {
            if releaseList != nil { break }
            try await Task.sleep(for: .milliseconds(10))
        }
        guard let finishRefresh = releaseList else {
            controller.dispose()
            XCTFail("The held refresh did not start.")
            return
        }

        await controller.decide(item, as: .dismissed)

        XCTAssertEqual(transport.decisionCalls, 0)
        finishRefresh()
        await refreshing.value
        XCTAssertFalse(controller.isRefreshing)
        controller.dispose()

        let staleTransport = SecurityReviewTransportStub()
        var staleListCalls = 0
        staleTransport.listHandler = {
            staleListCalls += 1
            if staleListCalls == 1 { return [item] }
            throw APIError.invalidResponse
        }
        staleTransport.decisionHandler = { _, _ in .stale }
        let staleController = SecurityReviewController(
            context: SecurityReviewRequestContext(ownerID: "owner-a", connectionVersion: 2, client: makeClient()),
            connectionIsCurrent: { true },
            transport: staleTransport
        )
        await staleController.refresh()
        await staleController.decide(item, as: .dismissed)
        XCTAssertTrue(staleController.staleList)
        await staleController.decide(item, as: .dismissed)
        XCTAssertEqual(staleTransport.decisionCalls, 1)
        staleController.dispose()
    }

    @MainActor
    func testSecurityReviewLateDecisionAfterDisposeCannotReconcileOrPublish() async throws {
        let item = try securityReviewItem()
        let transport = SecurityReviewTransportStub()
        transport.listHandler = { [item] }
        var connectionCurrent = true
        var resumeDecision: (@MainActor () -> Void)?
        transport.decisionHandler = { _, _ in
            await withCheckedContinuation { continuation in
                resumeDecision = { continuation.resume(returning: .saved) }
            }
        }
        let controller = SecurityReviewController(
            context: SecurityReviewRequestContext(ownerID: "owner-a", connectionVersion: 7, client: makeClient()),
            connectionIsCurrent: { connectionCurrent },
            transport: transport
        )
        await controller.refresh()
        let mutation = Task { await controller.decide(item, as: .dismissed) }
        for _ in 0..<50 {
            if resumeDecision != nil { break }
            try await Task.sleep(for: .milliseconds(10))
        }
        guard let finishDecision = resumeDecision else {
            controller.dispose()
            XCTFail("The held decision did not start.")
            return
        }
        XCTAssertEqual(controller.pendingIncidentID, item.incidentId)
        await controller.refresh()
        XCTAssertEqual(transport.listCalls, 1)
        connectionCurrent = false
        controller.dispose()
        finishDecision()
        await mutation.value

        XCTAssertEqual(transport.decisionCalls, 1)
        XCTAssertEqual(transport.listCalls, 1)
        XCTAssertTrue(controller.items.isEmpty)
        XCTAssertNil(controller.pendingIncidentID)
        XCTAssertEqual(controller.loadState, .loading)
        XCTAssertTrue(controller.message.isEmpty)
    }

    @MainActor
    func testSecurityReviewLateListAfterConnectionReplacementCannotPublish() async throws {
        let item = try securityReviewItem()
        let transport = SecurityReviewTransportStub()
        var connectionCurrent = true
        var releaseList: (@MainActor () -> Void)?
        transport.listHandler = {
            await withCheckedContinuation { continuation in
                releaseList = { continuation.resume(returning: [item]) }
            }
        }
        let controller = SecurityReviewController(
            context: SecurityReviewRequestContext(ownerID: "owner-a", connectionVersion: 11, client: makeClient()),
            connectionIsCurrent: { connectionCurrent },
            transport: transport
        )
        let refresh = Task { await controller.refresh() }
        for _ in 0..<50 {
            if releaseList != nil { break }
            try await Task.sleep(for: .milliseconds(10))
        }
        guard let finishList = releaseList else {
            controller.dispose()
            XCTFail("The held list read did not start.")
            return
        }

        connectionCurrent = false
        controller.dispose()
        finishList()
        await refresh.value

        XCTAssertTrue(controller.items.isEmpty)
        XCTAssertEqual(controller.loadState, .loading)
        XCTAssertFalse(controller.isRefreshing)
    }

    @MainActor
    private func securityReviewItem() throws -> SecurityReviewItem {
        try JSONDecoder().decode(SecurityReviewItem.self, from: Data(#"{"incidentId":"a2f7d86c-29ce-5c48-9d57-7fd5b2fd4ba1","revision":3,"confidence":"high","disposition":"unreviewed","category":"new_device","importance":7,"subject":"New sign-in","fromName":"Provider","observedAt":"2026-10-11T18:00:00Z","materialChangeReason":"A new device was reported.","evidence":{"eventType":"login","evidenceQuote":"A sign-in needs review."}}"#.utf8))
    }

    func testCallCheckinAnswerForwardsServerIssuedRevision() async throws {
        StubURLProtocol.prime([.success(status: 200, body: Data(#"{"ok":true}"#.utf8))])
        try await makeClient().answerCallCheckin(
            callId: "call-1",
            checkinId: "checkin-1",
            revision: 7,
            answer: "Yes, that works"
        )

        XCTAssertEqual(StubURLProtocol.urls.first?.path, "/api/mobile/v1/calls/call-1")
        let body = try XCTUnwrap(StubURLProtocol.bodies.first)
        let object = try XCTUnwrap(JSONSerialization.jsonObject(with: body) as? [String: String])
        XCTAssertEqual(object, [
            "action": "answer",
            "checkinId": "checkin-1",
            "revision": "7",
            "answer": "Yes, that works",
        ])
    }

    func testActivityDiscoveryEncodesQueryAndCursorAndAcceptsLegacyResponse() async throws {
        let testToken = "activity-query-test"
        StubURLProtocol.prime([], tokens: [
            "Bearer \(testToken)": [.success(status: 200, body: Data(#"{"items":[],"archivedCount":0}"#.utf8))],
        ])
        let cursor = "opaque+/=& cursor"
        let result = try await makeClient(token: testToken).activity(archived: true, query: "owner & older?", filter: "completed", cursor: cursor)
        let activityRequests = StubURLProtocol.requests.filter {
            $0.1.path == "/api/mobile/v1/activity"
                && $0.2.first(where: { $0.key.caseInsensitiveCompare("authorization") == .orderedSame })?.value == "Bearer \(testToken)"
        }
        XCTAssertEqual(activityRequests.count, 1, "This isolated client must issue one activity request")
        let url = try XCTUnwrap(activityRequests.first?.1)
        let query = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
        XCTAssertEqual(query.first(where: { $0.name == "cursor" })?.value, cursor)
        XCTAssertEqual(query.first(where: { $0.name == "q" })?.value, "owner & older?")
        XCTAssertEqual(query.first(where: { $0.name == "archived" })?.value, "true")
        XCTAssertEqual(query.first(where: { $0.name == "filter" })?.value, "completed")
        XCTAssertNil(result.nextCursor)
        XCTAssertNil(result.searchIncomplete)
        XCTAssertTrue(result.items.isEmpty)
    }

    func testActivityDiscoveryRetainsIdentityAndCoverage() async throws {
        StubURLProtocol.prime([.success(status: 200, body: Data(#"{"items":[],"archivedCount":2,"nextCursor":"older","searchIncomplete":true,"scanned":500,"captureStatus":"Unknown legacy evidence"}"#.utf8))])
        let result = try await makeClient().activity(archived: false)
        XCTAssertEqual(result.nextCursor, "older")
        XCTAssertEqual(result.searchIncomplete, true)
        XCTAssertEqual(result.scanned, 500)
        XCTAssertEqual(result.captureStatus, "Unknown legacy evidence")
    }

    func testActivityStatusReadsCompactLiveProjectionByTaskID() async throws {
        let id = "11000000-0000-0000-0000-000000000001"
        StubURLProtocol.prime([.success(status: 200, body: Data(#"{"id":"11000000-0000-0000-0000-000000000001","status":"running","progress":"Checking sources","spentUsd":"0.01","budgetUsdLimit":"0.50","updatedAt":"2026-10-11T12:00:00.000Z","archivedAt":null,"hasPendingApproval":false,"hasActiveAutonomy":false,"stuckWaiting":false}"#.utf8))])
        let result = try await makeClient().activityStatus(id: id)
        XCTAssertEqual(result.id, id)
        XCTAssertEqual(result.status, "running")
        XCTAssertNil(result.archivedAt)
        XCTAssertEqual(StubURLProtocol.urls.first?.path, "/api/mobile/v1/activity/\(id)")
        XCTAssertEqual(StubURLProtocol.attempts, ["GET"])
    }

    @MainActor
    func testActivityStatusFollowsPendingRunningDoneWithoutReplacingLoadedTitle() async throws {
        let id = "11000000-0000-0000-0000-000000000002"
        func body(_ status: String, _ progress: String) -> Data {
            Data(#"{"id":"\#(id)","status":"\#(status)","progress":"\#(progress)","spentUsd":"0.01","budgetUsdLimit":"0.50","updatedAt":"2026-10-11T12:00:00.000Z","archivedAt":null,"hasPendingApproval":false,"hasActiveAutonomy":false,"stuckWaiting":false}"#.utf8)
        }
        StubURLProtocol.prime([], paths: [
            "/api/mobile/v1/activity/\(id)": [
                .success(status: 200, body: body("pending", "Waiting to start")),
                .success(status: 200, body: body("running", "Working")),
                .success(status: 200, body: body("done", "Finished")),
            ],
        ])
        let model = AppModel(apiClient: makeClient())
        var loaded = ActivityItem(
            id: id, type: "chat_turn", status: "pending", title: "Compare options",
            progress: "Queued", trust: "owner", spentUsd: "0", budgetUsdLimit: "0.50",
            updatedAt: "2026-10-11T11:00:00Z", archivedAt: nil, hasPendingApproval: false,
            hasActiveAutonomy: false, stuckWaiting: false
        )
        for expected in ["pending", "running", "done"] {
            let response = await model.fetchActivityStatus(id: id)
            let status = try XCTUnwrap(response)
            loaded = loaded.applying(status)
            XCTAssertEqual(loaded.status, expected)
            XCTAssertEqual(loaded.title, "Compare options")
        }
        XCTAssertEqual(loaded.progress, "Finished")
        XCTAssertEqual(StubURLProtocol.urls.filter { $0.path == "/api/mobile/v1/activity/\(id)" }.count, 3)
    }

    @MainActor
    func testActivityStatusDiscardsResponseAfterOwnerReplacement() async throws {
        let model = try await notificationModel()
        let id = "11000000-0000-0000-0000-000000000003"
        let path = "/api/mobile/v1/activity/\(id)"
        let oldStatus = Data(#"{"id":"11000000-0000-0000-0000-000000000003","status":"running","progress":"Old owner","spentUsd":"0","budgetUsdLimit":"0.50","updatedAt":"2026-10-11T12:00:00.000Z","archivedAt":null,"hasPendingApproval":false,"hasActiveAutonomy":false,"stuckWaiting":false}"#.utf8)
        let prior = try JSONDecoder().decode(BootstrapResponse.self, from: notificationBootstrap())
        let replacement = BootstrapResponse(
            generatedAt: "2026-10-03T00:00:01Z",
            identity: .init(id: "replacement-owner", name: "Robin", avatarUrl: nil),
            shell: prior.shell,
            conversation: prior.conversation
        )
        StubURLProtocol.prime([], paths: [
            path: [.held(status: 200, body: oldStatus)],
            "/api/mobile/v1/bootstrap": [.success(status: 200, body: try JSONEncoder().encode(replacement))],
            "/api/mobile/v1/overview": [.success(status: 401, body: Data())],
        ])
        let oldRequest = Task { await model.fetchActivityStatusOutcome(id: id) }
        while !StubURLProtocol.isHoldingResponse(path: path) { await Task.yield() }
        await model.refreshAll(reportFailure: false)
        XCTAssertEqual(model.bootstrap?.identity.id, "replacement-owner")
        StubURLProtocol.releaseHeldResponse(path: path)
        let result = await oldRequest.value
        guard case .discarded = result else {
            return XCTFail("A response from a replaced owner must be discarded, not shown as unavailable")
        }
    }

    @MainActor
    func testCancelledActivityStatusRequestReturnsNoProjection() async throws {
        let id = "11000000-0000-0000-0000-000000000004"
        let path = "/api/mobile/v1/activity/\(id)"
        let body = Data(#"{"id":"11000000-0000-0000-0000-000000000004","status":"done","progress":"Finished","spentUsd":"0.01","budgetUsdLimit":"0.50","updatedAt":"2026-10-11T12:00:00.000Z","archivedAt":null,"hasPendingApproval":false,"hasActiveAutonomy":false,"stuckWaiting":false}"#.utf8)
        StubURLProtocol.prime([.held(status: 200, body: body)])
        let model = AppModel(apiClient: makeClient())
        let request = Task { await model.fetchActivityStatusOutcome(id: id) }
        while !StubURLProtocol.isHoldingResponse(path: path) { await Task.yield() }
        request.cancel()
        StubURLProtocol.releaseHeldResponse(path: path)
        let result = await request.value
        guard case .discarded = result else {
            return XCTFail("A canceled status request must not create an availability warning")
        }
    }

    @MainActor
    func testURLSessionCancellationDoesNotMarkActivityStatusUnavailable() async throws {
        let id = "11000000-0000-0000-0000-000000000007"
        let path = "/api/mobile/v1/activity/\(id)"
        StubURLProtocol.prime([], paths: [path: [.failure(URLError(.cancelled))]])
        let model = AppModel(apiClient: makeClient())
        let result = await model.fetchActivityStatusOutcome(id: id)
        guard case .discarded = result else {
            return XCTFail("URLSession cancellation is not a failed status refresh")
        }

        var availability = ActivityStatusAvailability()
        let key = ActivityStatusAvailabilityKey(ownerID: "owner-1", taskID: id)
        availability.record(result, for: key)
        XCTAssertNil(availability.notice(for: key, savedStatus: "running"))
    }

    @MainActor
    func testMissingActivityStatusDoesNotCloseLoadedTask() async throws {
        let id = "11000000-0000-0000-0000-000000000005"
        StubURLProtocol.prime([.success(status: 404, body: Data(#"{"error":"activity not found"}"#.utf8))])
        let model = AppModel(apiClient: makeClient())
        let response = await model.fetchActivityStatusOutcome(id: id)
        let loaded = ActivityItem(
            id: id, type: "chat_turn", status: "running", title: "Still checking",
            progress: "Looking for sources", trust: "owner", spentUsd: "0", budgetUsdLimit: "0.50",
            updatedAt: "2026-10-11T11:00:00Z", archivedAt: nil, hasPendingApproval: false,
            hasActiveAutonomy: false, stuckWaiting: false
        )
        guard case .unavailable = response else { return XCTFail("A current 404 should be reported as an unavailable refresh") }
        XCTAssertEqual(loaded.status, "running")
    }

    @MainActor
    func testActivityStatusUnavailableNoticeClearsAfterSuccessfulRefresh() async throws {
        let id = "11000000-0000-0000-0000-000000000006"
        let path = "/api/mobile/v1/activity/\(id)"
        let body = Data(#"{"id":"11000000-0000-0000-0000-000000000006","status":"running","progress":"Still checking","spentUsd":"0.01","budgetUsdLimit":"0.50","updatedAt":"2026-10-11T12:00:00.000Z","archivedAt":null,"hasPendingApproval":false,"hasActiveAutonomy":false,"stuckWaiting":false}"#.utf8)
        StubURLProtocol.prime([], paths: [path: [
            .success(status: 503, body: Data(#"{"error":"temporarily unavailable"}"#.utf8)),
            .success(status: 200, body: body),
        ]])
        let model = AppModel(apiClient: makeClient())
        let key = ActivityStatusAvailabilityKey(ownerID: "owner-1", taskID: id)
        var availability = ActivityStatusAvailability()
        XCTAssertNil(availability.notice(for: key, savedStatus: "running"), "Unqueried rows stay quiet")

        let first = await model.fetchActivityStatusOutcome(id: id)
        guard case .unavailable = first else { return XCTFail("A current 503 should be reported as unavailable") }
        availability.record(first, for: key)
        XCTAssertEqual(availability.notice(for: key, savedStatus: "running"),
                       "Latest update unavailable. Showing saved status.")

        let second = await model.fetchActivityStatusOutcome(id: id)
        guard case let .updated(status) = second else { return XCTFail("The next successful refresh should restore current status") }
        availability.record(second, for: key)
        XCTAssertEqual(status.status, "running")
        XCTAssertNil(availability.notice(for: key, savedStatus: "running"))
        XCTAssertEqual(StubURLProtocol.urls.filter { $0.path == path }.count, 2)
    }

    func testWorkspaceAdvertisesTypedSectionAvailability() async {
        StubURLProtocol.prime([.success(status: 200, body: Data("{}".utf8))])
        _ = try? await makeClient().workspace()

        let headers = StubURLProtocol.headers.first ?? [:]
        XCTAssertEqual(
            headers.first(where: { $0.key.caseInsensitiveCompare("x-assistant-workspace-sections") == .orderedSame })?.value,
            "1"
        )
        XCTAssertEqual(
            headers.first(where: { $0.key.caseInsensitiveCompare("x-assistant-billing-amounts") == .orderedSame })?.value,
            "1"
        )
    }

    @MainActor
    func testKnowledgeEditStopsBeforeMergeWhenEarlierMutationIsUnconfirmed() async {
        var calls: [String] = []
        let outcome = await performKnowledgeEditInOrder(
            itemID: "source",
            originalLabel: "Old name",
            originalKind: "person",
            submittedLabel: "New name",
            submittedKind: "organization",
            mergeTargetID: "target",
            update: { _, action, value in
                calls.append("\(action):\(value)")
                return action == "rename"
            },
            merge: { _, _ in
                calls.append("merge")
                return true
            }
        )
        XCTAssertEqual(outcome, .typeNotConfirmed(nameChanged: true))
        XCTAssertEqual(calls, ["rename:New name", "retype:organization"],
            "An unconfirmed retype must prevent the destructive merge")

        calls = []
        let renameFailure = await performKnowledgeEditInOrder(
            itemID: "source",
            originalLabel: "Old name",
            originalKind: "person",
            submittedLabel: "New name",
            submittedKind: "organization",
            mergeTargetID: "target",
            update: { _, action, _ in
                calls.append(action)
                return false
            },
            merge: { _, _ in
                calls.append("merge")
                return true
            }
        )
        XCTAssertEqual(renameFailure, .nameNotConfirmed)
        XCTAssertEqual(calls, ["rename"])
    }

    func testBoundedFileReaderReturnsSmallFileAndRejectsKnownOversize() async throws {
        let directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("assistant-file-import-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let small = directory.appendingPathComponent("small.txt")
        let contents = Data("bounded sample".utf8)
        try contents.write(to: small)

        let read = try await AssistantBoundedFileReader.read(from: small, maxBytes: 64)
        XCTAssertEqual(read, contents)
        do {
            _ = try await AssistantBoundedFileReader.read(from: small, maxBytes: 4)
            XCTFail("Oversized input must be rejected before upload")
        } catch AssistantFileImportError.tooLarge(let limit) {
            XCTAssertEqual(limit, 4)
        }
    }

    func testImprovementDecisionPreservesAdvisoryAcknowledgment() async throws {
        StubURLProtocol.prime([
            .success(status: 200, body: Data(#"{"ok":true,"outcome":"acknowledged","enacted":false,"detail":"Reviewed; no live settings changed."}"#.utf8))
        ])
        let result = try await makeClient().updateImprovement(id: "proposal-1", action: "apply")
        XCTAssertEqual(result.outcome, "acknowledged")
        XCTAssertEqual(result.enacted, false)
        XCTAssertEqual(result.receiptTitle, "Marked reviewed")
        XCTAssertEqual(result.receiptDetail, "Reviewed; no live settings changed.")
        XCTAssertEqual(StubURLProtocol.attempts, ["POST"])
        XCTAssertEqual(StubURLProtocol.urls.first?.path, "/api/mobile/v1/improvements/proposal-1")
        let body = try XCTUnwrap(StubURLProtocol.bodies.first)
        XCTAssertEqual(try JSONSerialization.jsonObject(with: body) as? [String: String], ["action": "apply"])
    }

    func testImprovementCodeFixRequestCarriesInvestigationIdentity() async throws {
        StubURLProtocol.prime([
            .success(status: 200, body: Data(#"{"ok":true,"repairIssueId":"repair-1"}"#.utf8))
        ])
        let result = try await makeClient().updateImprovement(id: "proposal-1", action: "request_fix")
        XCTAssertEqual(result.repairIssueId, "repair-1")
        XCTAssertEqual(result.receiptTitle, "Code-fix report linked", "An older response identifies a report without promising a new coding run")
        XCTAssertNil(result.enacted, "Requesting an investigation is not a settings change")
        let body = try XCTUnwrap(StubURLProtocol.bodies.first)
        XCTAssertEqual(try JSONSerialization.jsonObject(with: body) as? [String: String], ["action": "request_fix"])
    }

    @MainActor
    func testRejectedImprovementDecisionDoesNotRefreshOrConfirm() async {
        StubURLProtocol.prime([
            .success(status: 409, body: Data(#"{"error":"The requested model is unavailable."}"#.utf8))
        ])
        let model = AppModel(apiClient: makeClient())
        let proposal = WorkspaceImprovement(id: "proposal-1", kind: "model_role", title: "Swap model", rationale: "Evaluate cost", suggestion: "Try another model", evidenceCount: 3, applyable: true, createdAt: "2026-10-03")
        let result = await model.updateImprovement(proposal, action: "apply")
        XCTAssertEqual(result?.ok, false)
        XCTAssertEqual(result?.detail, "The requested model is unavailable.")
        XCTAssertEqual(model.errorMessage, "The requested model is unavailable.")
        XCTAssertEqual(StubURLProtocol.attempts, ["POST"])
    }

    func testIssueReportSendsDetailsToRepairEndpoint() async throws {
        StubURLProtocol.prime([
            .success(status: 200, body: Data(#"{"ok":true,"issueId":"repair-1"}"#.utf8))
        ])
        try await makeClient().reportRepair(title: "Calendar event missing", summary: "What happened:\nNo event appeared.\n\nWhat I expected:\nThe saved event should appear.")
        XCTAssertEqual(StubURLProtocol.attempts, ["POST"])
        XCTAssertEqual(StubURLProtocol.urls.first?.path, "/api/mobile/v1/repairs")
        let body = try XCTUnwrap(StubURLProtocol.bodies.first)
        let payload = try XCTUnwrap(JSONSerialization.jsonObject(with: body) as? [String: String])
        XCTAssertNil(payload["sourceTaskId"])
        XCTAssertEqual(payload["title"], "Calendar event missing")
        XCTAssertEqual(payload["summary"], "What happened:\nNo event appeared.\n\nWhat I expected:\nThe saved event should appear.")
    }

    func testIssueReportIncludesExplicitlySelectedTask() async throws {
        StubURLProtocol.prime([
            .success(status: 200, body: Data(#"{"ok":true,"issueId":"repair-1"}"#.utf8))
        ])
        try await makeClient().reportRepair(title: "Calendar event missing", summary: "The saved event did not appear.", sourceTaskId: "task-1")
        let body = try XCTUnwrap(StubURLProtocol.bodies.first)
        let payload = try XCTUnwrap(JSONSerialization.jsonObject(with: body) as? [String: String])
        XCTAssertEqual(payload["sourceTaskId"], "task-1")
    }

    @MainActor
    func testRejectedIssueReportDoesNotClaimSuccessOrRefresh() async {
        StubURLProtocol.prime([
            .success(status: 409, body: Data(#"{"error":"Could not report issue"}"#.utf8))
        ])
        let model = AppModel(apiClient: makeClient())
        let saved = await model.reportRepair(title: "Calendar event missing", summary: "The saved event did not appear.")
        XCTAssertFalse(saved)
        XCTAssertNotNil(model.errorMessage)
        XCTAssertEqual(StubURLProtocol.attempts, ["POST"])
    }

    @MainActor
    func testKnowledgeConnectionSaveAcceptsCommittedIDsAndRefreshesGraph() async throws {
        let graph = RelationshipGraphFixture.snapshot()
        StubURLProtocol.prime([
            .success(status: 201, body: Data(#"{"memoryId":"memory-1","relationId":"relation-1"}"#.utf8)),
            .success(status: 200, body: try JSONEncoder().encode(graph))
        ])
        let model = AppModel(apiClient: makeClient())
        let mutation = KnowledgeConnectionMutation(subjectLabel: "Ada", subjectKind: "person", subjectId: "node-0",
            predicate: "works_at", objectLabel: "Acme", objectKind: "organization", objectId: "node-6", note: "")
        let saved = await model.createKnowledgeConnection(mutation)
        XCTAssertTrue(saved, "The accepted save must reach the form's dismissal and graph refresh callback")
        XCTAssertNil(model.errorMessage)
        let refreshed = saved ? await model.relationshipGraph(entityID: "node-0") : nil
        XCTAssertEqual(refreshed?.edges, graph.edges)
        XCTAssertEqual(StubURLProtocol.attempts, ["POST", "GET"])
    }

    @MainActor
    func testKnowledgeConnectionReturnsTheCommittedIDForSuggestionScope() async throws {
        StubURLProtocol.prime([.success(status: 201, body: Data(#"{"memoryId":"family-memory","relationId":"family-relation"}"#.utf8))])
        let model = AppModel(apiClient: makeClient())
        let id = await model.createKnowledgeConnectionID(.init(subjectLabel: "Morgan", subjectKind: "person", subjectId: "mom",
            predicate: "mother_of", objectLabel: "Alex", objectKind: "person", objectId: "me", note: ""))
        XCTAssertEqual(id, "family-relation")
        XCTAssertEqual(StubURLProtocol.attempts, ["POST"], "Saving must not silently create inferred connections")
    }

    @MainActor
    func testKnowledgeConnectionCorrectionAcceptsCommittedIDs() async throws {
        StubURLProtocol.prime([
            .success(status: 201, body: Data(#"{"memoryId":"replacement-memory","relationId":"replacement-relation"}"#.utf8))
        ])
        let model = AppModel(apiClient: makeClient())
        let mutation = KnowledgeConnectionMutation(subjectLabel: "Ada", subjectKind: "person", subjectId: "node-0",
            predicate: "works_at", objectLabel: "Acme", objectKind: "organization", objectId: "node-6", note: "")
        let saved = await model.correctKnowledgeRelation(id: "old-relation", mutation: mutation)
        XCTAssertTrue(saved)
        XCTAssertNil(model.errorMessage)
        XCTAssertEqual(StubURLProtocol.attempts, ["POST"])
    }

    @MainActor
    func testKnowledgeConnectionRejectedSaveRemainsAFailure() async {
        StubURLProtocol.prime([.success(status: 400, body: Data(#"{"error":"Choose a different item."}"#.utf8))])
        let model = AppModel(apiClient: makeClient())
        let mutation = KnowledgeConnectionMutation(subjectLabel: "Ada", subjectKind: "person", subjectId: "node-0",
            predicate: "knows", objectLabel: "Ada", objectKind: "person", objectId: "node-0", note: "")
        let saved = await model.createKnowledgeConnection(mutation)
        XCTAssertFalse(saved)
        XCTAssertEqual(StubURLProtocol.attempts, ["POST"])
    }

    @MainActor
    func testSavedCardRefreshPostsSourceRefreshWithoutPretendingContentIsNew() async throws {
        let original = ChatMessage(id: "card-message", role: .assistant, parts: [RichMessageFixture.generated(stale: true)])
        StubURLProtocol.prime([], paths: [
            "/api/mobile/v1/cards/saved-1": [.success(status: 202, body: Data(#"{"ok":true,"taskId":"refresh-2","refreshState":"refreshing"}"#.utf8))],
        ])
        let model = AppModel(apiClient: makeClient(), initialMessages: [original])
        let failure = await model.refreshSavedCard(id: "saved-1")
        XCTAssertNil(failure)
        XCTAssertTrue(try XCTUnwrap(model.messages.first).hasRefreshingCard)
        guard case let .object(data)? = model.messages.first?.parts.first?.data else { return XCTFail("Missing card") }
        XCTAssertEqual(data["updatedAt"], .string("2026-09-19T18:00:00.000Z"))
        XCTAssertEqual(data["stale"], .bool(true))
        XCTAssertEqual(StubURLProtocol.urls.first?.path, "/api/mobile/v1/cards/saved-1")
        let body = try JSONSerialization.jsonObject(with: XCTUnwrap(StubURLProtocol.bodies.first))
        let request = try XCTUnwrap(body as? [String: String])
        XCTAssertEqual(request["action"], "refresh")
        XCTAssertEqual(request["expectedRevisionId"], "r1")
        XCTAssertNotNil(UUID(uuidString: try XCTUnwrap(request["operationId"])))
        XCTAssertEqual(StubURLProtocol.attempts, ["POST"])
    }

    @MainActor
    func testFailedCardRefreshRetainsSnapshotAndReturnsInlineError() async {
        let original = ChatMessage(id: "card-message", role: .assistant, parts: [RichMessageFixture.generated(stale: true)])
        StubURLProtocol.prime([], paths: [
            "/api/mobile/v1/cards/saved-1": [.success(status: 503, body: Data(#"{"error":"The source is unavailable."}"#.utf8))],
        ])
        let model = AppModel(apiClient: makeClient(), initialMessages: [original])
        let failure = await model.refreshSavedCard(id: "saved-1")
        XCTAssertEqual(failure, "The source is unavailable.")
        XCTAssertEqual(model.messages, [original])
        XCTAssertNil(model.errorMessage)
    }

    @MainActor
    func testCardRefreshPrioritizesItsRowOverOldDecisionReceipts() async throws {
        let card = ChatMessage(id: "card-message", role: .assistant, parts: [RichMessageFixture.generated(stale: true)])
        let receipts = (0..<12).map { index in
            ChatMessage(id: "receipt-\(index)", role: .assistant, parts: [.init(type: "approval", status: "approved")])
        }
        let conversation = ConversationView(conversation: .init(id: "chat", title: "Cards", modelOverride: nil,
            archivedAt: nil, isPrimary: true), agentName: "Assistant", agentTimezone: "UTC",
            messages: [card] + receipts, models: [], goalTitle: nil, canArchive: false, cursor: nil, asyncTurn: nil)
        let stale = ChatUpdates(taskStatus: nil, messages: [], refreshed: [card], superseded: nil,
            nextCursor: nil, hasMore: false, activity: [])
        StubURLProtocol.prime([
            .success(status: 200, body: try JSONEncoder().encode(conversation)),
            .success(status: 202, body: Data(#"{"ok":true,"taskId":"refresh-2","refreshState":"refreshing"}"#.utf8)),
            .success(status: 200, body: try JSONEncoder().encode(stale))
        ])
        let model = AppModel(apiClient: makeClient())
        _ = await model.openConversation(id: "chat")
        let failure = await model.refreshSavedCard(id: "saved-1")
        XCTAssertNil(failure)
        let reread = try XCTUnwrap(StubURLProtocol.urls.last)
        let refreshedIDs = URLComponents(url: reread, resolvingAgainstBaseURL: false)?.queryItems?
            .first { $0.name == "refresh" }?.value?.split(separator: ",")
        XCTAssertEqual(refreshedIDs?.first, "card-message")
        XCTAssertEqual(refreshedIDs?.count, 10)
        XCTAssertEqual(model.messages.filter(\.hasRefreshingCard).map(\.id), ["card-message"])
    }

    @MainActor
    func testCardRefreshCannotBeStartedTwiceWhileSaving() async {
        StubURLProtocol.prime([.stream(body: Data())])
        let model = AppModel(apiClient: makeClient(), initialMessages: [
            ChatMessage(id: "m", role: .assistant, parts: [RichMessageFixture.generated()])
        ])
        let first = Task { await model.refreshSavedCard(id: "saved-1") }
        while StubURLProtocol.attempts.isEmpty { await Task.yield() }
        let duplicate = await model.refreshSavedCard(id: "saved-1")
        XCTAssertEqual(duplicate, "This card is already refreshing.")
        XCTAssertEqual(StubURLProtocol.attempts, ["POST"])
        first.cancel()
        let failure = await first.value
        XCTAssertNotNil(failure)
        XCTAssertFalse(model.messages[0].hasRefreshingCard)
    }

    func testGraphSearchAsksForNamesOnlyAndReadsEitherServerShape() async throws {
        // The new lean search, and an older server that ignores `mode` and
        // answers with the browse overview — both carry `entities`.
        let lean = #"{"entities":[{"id":"e1","label":"Baldvin","kind":"person","canonicalKey":"person:baldvin"}]}"#
        let overview = #"{"totalEntities":1,"entities":[{"id":"e1","label":"Baldvin","kind":"person","canonicalKey":"person:baldvin"}],"relations":[]}"#
        for body in [lean, overview] {
            StubURLProtocol.prime([.success(status: 200, body: Data(body.utf8))])
            let found = try await makeClient().searchKnowledge(query: "Bald")
            XCTAssertEqual(found.map(\.id), ["e1"])
            let url = try XCTUnwrap(StubURLProtocol.urls.first)
            let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
            XCTAssertEqual(items.first { $0.name == "mode" }?.value, "search")
            XCTAssertEqual(items.first { $0.name == "q" }?.value, "Bald")
        }
    }

    func testRelationshipGraphOmitsAbsentQueryIdentifiers() async throws {
        let body = try JSONEncoder().encode(RelationshipGraphSnapshot.empty)
        for (person, entity, expected) in [(nil, nil, Set<String>()), ("person-id", nil, ["person"]), (nil, "entity-id", ["entity"])] as [(String?, String?, Set<String>)] {
            StubURLProtocol.prime([.success(status: 200, body: body)])
            _ = try await makeClient().relationshipGraph(personID: person, entityID: entity)
            let url = try XCTUnwrap(StubURLProtocol.urls.first)
            let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
            XCTAssertEqual(Set(items.map(\.name)), expected)
            XCTAssertTrue(items.allSatisfy { $0.value?.isEmpty == false })
        }
    }

    func testSpendingBreakdownPreservesEntriesAndSeparatesUnknownFromZero() {
        let breakdown = SpendingBreakdown(rows: [
            ("Small", "1", 1), ("Unknown", nil, 2), ("Largest", "4", 3),
            ("Zero", "0", 4), ("Invalid", "nan", 5), ("Negative", "-2", 6),
            ("Infinite", "inf", 7), ("Tie", "1", 8), ("Tiny", "0.0000001", 9)
        ])
        XCTAssertEqual(breakdown.entries.count, 9)
        XCTAssertEqual(breakdown.entries.map(\.label), ["Largest", "Small", "Tie", "Tiny", "Zero",
            "Unknown", "Invalid", "Negative", "Infinite"])
        XCTAssertEqual(Set(breakdown.entries.map(\.id)).count, 9)
        XCTAssertEqual(breakdown.fraction(for: breakdown.entries[0]), 1)
        XCTAssertEqual(breakdown.fraction(for: breakdown.entries[1]), 0.25)
        XCTAssertEqual(breakdown.entries[3].amountLabel, "< $0.000001")
        XCTAssertNotNil(breakdown.entries[4].amount)
        XCTAssertNil(breakdown.entries[5].amount)
        XCTAssertEqual(breakdown.entries[5].amountLabel, "Unavailable")
        let zeros = SpendingBreakdown(rows: [("Zero", "0", 0)])
        XCTAssertEqual(zeros.fraction(for: zeros.entries[0]), 0)
        let large = SpendingBreakdown(rows: [("Large", String(Double.greatestFiniteMagnitude), 1)])
        XCTAssertEqual(large.fraction(for: large.entries[0]), 1)
    }

    func testOrganizerStatusDoesNotImplyCompletionFromUnknownOrActiveStatus() {
        XCTAssertEqual(MemoryOrganizerPanel.statusLabel("done"), "Last run completed")
        XCTAssertEqual(MemoryOrganizerPanel.statusLabel("running"), "Organizing memory")
        XCTAssertEqual(MemoryOrganizerPanel.statusLabel("failed"), "Last run failed")
        XCTAssertEqual(MemoryOrganizerPanel.statusLabel("new_status"), "Organizer update")
        XCTAssertEqual(MemoryOrganizerPanel.statusLabel(nil), "Ready to organize")
    }

    @MainActor
    func testMemoryOrganizerAndSpendingVisualStates() async throws {
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        let rows: [(String, String?, Int)] = [
            ("Research", "3.6", 22), ("Calendar assistance", "1.2", 14),
            ("Memory organization", "0.034", 9), ("Travel planning", "0.0025", 2),
            ("Documents", "0", 4), ("Other provider", nil, 1), ("Small request", "0.0000001", 1)
        ]
        for (name, scheme, width, size, expanded, status) in [
            ("light", ColorScheme.light, CGFloat(393), DynamicTypeSize.large, false, "done"),
            ("dark", ColorScheme.dark, CGFloat(393), DynamicTypeSize.large, false, "running"),
            ("compact", ColorScheme.light, CGFloat(320), DynamicTypeSize.large, false, "failed"),
            ("accessible", ColorScheme.light, CGFloat(393), DynamicTypeSize.accessibility3, false, "done"),
            ("expanded", ColorScheme.light, CGFloat(393), DynamicTypeSize.large, true, "done")
        ] {
            for page in ["memory", "costs"] {
                let window = UIWindow(windowScene: scene)
                window.frame = CGRect(x: 0, y: 0, width: width, height: 852)
                window.overrideUserInterfaceStyle = scheme == .light ? .light : .dark
                let content = NavigationStack {
                    ScrollView {
                        if page == "memory" {
                            MemoryOrganizerPanel(pendingCount: 17,
                                latest: WorkspaceMemoryOrganizer(id: "visual", status: status,
                                    progress: "consolidation: 17 memories reviewed in 2 batch(es) across 3 people, 5 duplicates expired, 0 contradictions resolved, 4 facts unified, owner card recompiled",
                                    updatedAt: "2026-09-06T20:00:00Z"), requestInFlight: false, organize: {}, showsDetails: expanded)
                                .padding(16)
                        } else {
                            SpendingBreakdownCard(title: "By source", rows: rows, showingAll: expanded).padding(16)
                        }
                    }
                    .navigationTitle(page == "memory" ? "Memory" : "Costs")
                    .assistantSubmenuChrome()
                }.environment(\.colorScheme, scheme).environment(\.dynamicTypeSize, size)
                window.rootViewController = UIHostingController(rootView: content)
                window.isHidden = false
                defer { window.isHidden = true; window.rootViewController = nil }
                try await Task.sleep(for: .milliseconds(350))
                window.layoutIfNeeded()
                let image = UIGraphicsImageRenderer(bounds: window.bounds).image { _ in
                    window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
                }
                let attachment = XCTAttachment(image: image)
                attachment.name = "detail-\(page)-\(name)"
                attachment.lifetime = .keepAlways
                add(attachment)
            }
        }
    }

    func testVisualSummaryKeepsEveryStatusAndRejectsInvalidChartValues() {
        let summary = ActivityVisualSummary(statuses: ["waiting_approval", "waiting_budget", "waiting_estimated_cost", "needs_attention",
            "pending", "running", "sleeping", "waiting_event", "done", "failed", "cancelled", "new_status"])
        XCTAssertEqual(summary.counts, [4, 2, 2, 1, 2, 1])
        XCTAssertEqual(AssistantChartScale.shares([0, -1, .nan, .infinity]), [0, 0, 0, 0])
        XCTAssertEqual(AssistantChartScale.shares([]), [])
        XCTAssertEqual(AssistantChartScale.shares([1, 3]), [0.25, 0.75])
        XCTAssertEqual(AssistantChartScale.shares([.greatestFiniteMagnitude, .greatestFiniteMagnitude]), [0.5, 0.5])
        XCTAssertNil(AssistantMotion.response(reduceMotion: true))
        XCTAssertNotNil(AssistantMotion.response(reduceMotion: false))
        XCTAssertNotEqual(relative("2026-09-06T20:00:00Z"), "2026-09-06T20:00:00Z")
        XCTAssertEqual(relative("Unknown date"), "Unknown date")
    }

    @MainActor
    func testVisualConsistencyActivityGoalsAndEditorSnapshots() async throws {
        let goal = GoalRecord(id: "visual-goal", title: "Plan the weekend", description: "A relaxed family trip.",
            status: "active", priority: 3, progress: "Found **three places** with space for everyone.",
            nextAction: "Compare travel times and cancellation policies before choosing.", targetDate: nil,
            createdAt: "2026-09-06", updatedAt: "2026-09-06", archivedAt: nil,
            mirrorToPrimary: false, autonomy: false, taintedOrigin: false)
        let overview = OverviewResponse(generatedAt: "2026-09-06",
            activity: ActivityList(items: [
                ActivityItem(id: "done", type: "chat_turn", status: "done", title: "Find places for lunch",
                    progress: "Compared **three options** along your route, with opening hours and travel times.",
                    trust: "owner", spentUsd: "0.008", budgetUsdLimit: "0.50", updatedAt: "2026-09-06T20:00:00Z",
                    archivedAt: nil, hasPendingApproval: false),
                ActivityItem(id: "running", type: "scheduled", status: "running", title: "Check the weekend forecast",
                    progress: "Checking the forecast for your destination.", trust: "owner", spentUsd: "0.003",
                    budgetUsdLimit: "0.02", updatedAt: "2026-09-06T20:00:00Z", archivedAt: nil, hasPendingApproval: false)
            ], archivedCount: 0),
            goals: GoalsDashboard(items: [GoalDashboardItem(goal: goal, conversationId: "visual-chat",
                workActive: false, automation: nil, cadenceLabel: "On demand", blockedQuestion: "", stalled: false)], archivedCount: 0),
            approvals: ApprovalInbox(pending: [], resolved: []),
            documents: DocumentsOverview(documents: [], stats: DocumentStats(total: 0, ready: 0, pending: 0, chunks: 0),
                primaryConversationId: "visual-chat"))
        StubURLProtocol.prime([.success(status: 200, body: try JSONEncoder().encode(overview))])
        let model = AppModel(apiClient: makeClient())
        await model.refreshOverview()
        XCTAssertEqual(model.overview?.activity.items.count, 2)
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        for (name, scheme, width, size) in [
            ("light", ColorScheme.light, CGFloat(393), DynamicTypeSize.large),
            ("dark", ColorScheme.dark, CGFloat(393), DynamicTypeSize.large),
            ("compact", ColorScheme.light, CGFloat(320), DynamicTypeSize.large),
            ("accessible", ColorScheme.light, CGFloat(393), DynamicTypeSize.accessibility3)
        ] {
            for page in ["activity", "goals", "editor"] {
                let window = UIWindow(windowScene: scene)
                window.frame = CGRect(x: 0, y: 0, width: width, height: 852)
                window.overrideUserInterfaceStyle = scheme == .light ? .light : .dark
                let content = NavigationStack {
                    if page == "activity" { ActivityView() }
                    else if page == "goals" { GoalsView() }
                    else {
                        AssistantForm {
                            Section("Details") {
                                TextField("Name", text: .constant("Weekend plan"))
                                Toggle("Keep updated", isOn: .constant(true))
                            }
                            Section("Evidence") {
                                DisclosureGroup("Recorded details", isExpanded: .constant(true)) {
                                    Text("Only confirmed information is shown here.")
                                }
                                DisclosureGroup("Source messages") { Text("Source preview") }
                            }
                        }
                        .disclosureGroupStyle(AssistantEvidenceDisclosureStyle())
                        .navigationTitle("Edit details")
                    }
                }
                .environment(model).environment(\.colorScheme, scheme)
                .environment(\.dynamicTypeSize, size)
                window.rootViewController = UIHostingController(rootView: content)
                window.isHidden = false
                defer { window.isHidden = true; window.rootViewController = nil }
                try await Task.sleep(for: .milliseconds(350))
                window.layoutIfNeeded()
                let image = UIGraphicsImageRenderer(bounds: window.bounds).image { _ in
                    window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
                }
                let attachment = XCTAttachment(image: image)
                attachment.name = "visual-\(page)-\(name)"
                attachment.lifetime = .keepAlways
                add(attachment)
            }
        }
    }

    @MainActor
    func testMemoryHomeSnapshots() async throws {
        func fact(_ id: String, _ content: String, domain: String, confirmed: Bool = true, pinned: Bool = false) -> String {
            #"{"id":"\#(id)","content":"\#(content)","kind":"fact","domain":"\#(domain)","ownerConfirmed":\#(confirmed),"pinned":\#(pinned),"importance":3,"createdAt":"2026-09-20T10:00:00Z"}"#
        }
        let facts = [
            fact("f1", "Prefers window seats on flights longer than two hours.", domain: "preferences", pinned: true),
            fact("f2", "Works at Northstar Studio as a design lead.", domain: "work"),
            fact("f3", "Allergic to shellfish.", domain: "health", confirmed: false),
            fact("f4", "Lives in Oakland with Robin.", domain: "home"),
            fact("f5", "Runs on Tuesday and Thursday mornings.", domain: "preferences"),
            fact("f6", "Speaks Portuguese.", domain: "identity"),
        ].joined(separator: ",")
        let review = fact("r1", "Is planning to move to Lisbon next spring.", domain: "home", confirmed: false)
        let workspace = """
        {"generatedAt":"2026-09-26T10:00:00Z","chats":{"current":[],"archived":[]},
         "memory":{"ownerName":"Alex","ownerContactId":"owner","health":{"totalUsable":42,"notYetOrganized":3,"awaitingReview":1,"ownerConfirmed":17,"lastOrganizedAt":null},
           "facts":[\(facts)],"awaitingReview":[\(review)],"peopleCount":4,"people":[],
           "card":{"content":"Alex is a design lead in Oakland.","compiledAt":"2026-09-25T10:00:00Z"},
           "voiceStats":{"total":12,"auto":9,"uploaded":3},"latestOrganizer":null},
         "skills":[],"capabilities":[],
         "settings":{"agent":{"name":"Assistant","timezone":"UTC","locale":"en-US","signature":""},"schedules":[],"reminders":[],"policies":[],"goalAutomationCount":0},
         "costs":{"dailySpentUsd":0,"monthlySpentUsd":0,"heldUsd":0,"dailyLimitUsd":null,"monthlyLimitUsd":null,"taskDefaultLimit":null,"parkedTasks":0,"bySource":[],"byModel":[],"held":[],"topTasks":[],"recent":[]},
         "anomalies":[],"improvements":[],"imports":null}
        """
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        for (name, scheme, size) in [
            ("light", ColorScheme.light, DynamicTypeSize.large),
            ("dark", ColorScheme.dark, DynamicTypeSize.large),
            ("accessible", ColorScheme.light, DynamicTypeSize.accessibility2),
        ] {
            StubURLProtocol.prime([
                .success(status: 200, body: Data(workspace.utf8)),
                .success(status: 200, body: try JSONEncoder().encode(RelationshipGraphFixture.snapshot())),
            ])
            let model = AppModel(apiClient: makeClient())
            await model.refreshWorkspace()
            XCTAssertEqual(model.workspace?.memory.facts.count, 6)
            let window = UIWindow(windowScene: scene)
            window.frame = CGRect(x: 0, y: 0, width: 393, height: 852)
            window.overrideUserInterfaceStyle = scheme == .light ? .light : .dark
            window.rootViewController = UIHostingController(rootView:
                NavigationStack { MemoryView() }.environment(model)
                    .environment(\.colorScheme, scheme).environment(\.dynamicTypeSize, size))
            window.isHidden = false
            defer { window.isHidden = true; window.rootViewController = nil }
            try await Task.sleep(for: .milliseconds(900))
            window.layoutIfNeeded()
            let image = UIGraphicsImageRenderer(bounds: window.bounds).image { _ in
                window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
            }
            let attachment = XCTAttachment(image: image)
            attachment.name = "memory-home-\(name)"; attachment.lifetime = .keepAlways; add(attachment)
        }
    }

    @MainActor
    func testGraphCanvasAccessibilityUsesFocusedEndpointForEachSupportedRelation() throws {
        func edge(
            id: String, subjectID: String, predicate: String,
            objectID: String, forward: String, inverse: String,
            status: String = "confirmed", evidenceCount: Int = 2
        ) -> RelationshipGraphEdge {
            let subjectView = KnowledgeAssertionEndpointView(
                assertionId: id, semanticRevision: 1, focusEntityId: subjectID,
                relatedEntityId: objectID, direction: "forward", subjectEntityId: subjectID,
                predicate: predicate, objectEntityId: objectID, text: forward,
                accessibilityText: forward, evidenceCount: evidenceCount, reviewStatus: status
            )
            let objectView = KnowledgeAssertionEndpointView(
                assertionId: id, semanticRevision: 1, focusEntityId: objectID,
                relatedEntityId: subjectID, direction: "inverse", subjectEntityId: subjectID,
                predicate: predicate, objectEntityId: objectID, text: inverse,
                accessibilityText: inverse, evidenceCount: evidenceCount, reviewStatus: status
            )
            return RelationshipGraphEdge(
                id: id, subjectId: subjectID, objectId: objectID, predicate: predicate,
                reviewStatus: status, sourceContent: "A synthetic source quotation.",
                presentation: KnowledgePresentation(sentence: forward, label: predicate, accessibleLabel: forward),
                validFrom: nil, validUntil: nil, endpointViews: [subjectView, objectView]
            )
        }

        func values(for edge: RelationshipGraphEdge, focus: String) throws -> [String: String] {
            let snapshot = RelationshipGraphSnapshot(
                nodes: [
                    RelationshipGraphNode(id: edge.subjectId, label: edge.subjectId, kind: "person"),
                    RelationshipGraphNode(id: edge.objectId, label: edge.objectId, kind: "person"),
                ],
                edges: [edge], totalEdges: 1, truncated: false, focusId: focus
            )
            let view = RelationshipGraphCanvasView(frame: CGRect(x: 0, y: 0, width: 390, height: 640))
            view.configure(snapshot: snapshot, selectedID: focus, dark: false, reduceMotion: true)
            let elements = try XCTUnwrap(view.accessibilityElements as? [UIAccessibilityElement])
            return Dictionary(uniqueKeysWithValues: elements.compactMap { element in
                guard let label = element.accessibilityLabel else { return nil }
                return (label, element.accessibilityValue ?? "")
            })
        }

        let cases: [(RelationshipGraphEdge, String, String)] = [
            (edge(id: "parent", subjectID: "parent", predicate: "parent_of",
                  objectID: "child", forward: "Parent is the parent of Child",
                  inverse: "Child is the child of Parent"), "Parent is the parent of Child", "Child is the child of Parent"),
            (edge(id: "child", subjectID: "child", predicate: "child_of",
                  objectID: "parent", forward: "Child is the child of Parent",
                  inverse: "Parent is the parent of Child"), "Child is the child of Parent", "Parent is the parent of Child"),
            (edge(id: "work", subjectID: "worker", predicate: "works_at",
                  objectID: "company", forward: "Alex works at Acme",
                  inverse: "Alex works at Acme"), "Alex works at Acme", "Alex works at Acme"),
            (edge(id: "sibling", subjectID: "alex", predicate: "sibling_of",
                  objectID: "robin", forward: "Alex is a sibling of Robin",
                  inverse: "Robin is a sibling of Alex"), "Alex is a sibling of Robin", "Robin is a sibling of Alex"),
            (edge(id: "spouse", subjectID: "alex", predicate: "spouse_of",
                  objectID: "robin", forward: "Alex is the spouse of Robin",
                  inverse: "Robin is the spouse of Alex"), "Alex is the spouse of Robin", "Robin is the spouse of Alex"),
        ]

        for (edge, forward, inverse) in cases {
            let byNode = try values(for: edge, focus: edge.objectId)
            XCTAssertTrue(byNode[edge.subjectId]?.contains(forward) == true, "Subject value for \(edge.predicate)")
            XCTAssertTrue(byNode[edge.objectId]?.contains(inverse) == true, "Object value for \(edge.predicate)")
            XCTAssertTrue(byNode[edge.subjectId]?.contains("2 evidence items") == true)
            XCTAssertTrue(byNode[edge.objectId]?.contains("2 evidence items") == true)
            XCTAssertTrue(byNode[edge.subjectId]?.contains("confirmed") == true)
            XCTAssertTrue(byNode[edge.objectId]?.contains("confirmed") == true)
        }
    }

    @MainActor
    func testGraphCanvasAccessibilityKeepsPerAssertionStateAndHonestLegacyProvenanceBounded() throws {
        func makeEdge(_ id: String, _ subjectID: String, _ objectID: String,
                      _ predicate: String, _ status: String,
                      _ sentence: String, endpointViews: [KnowledgeAssertionEndpointView]? = nil) -> RelationshipGraphEdge {
            RelationshipGraphEdge(
                id: id, subjectId: subjectID, objectId: objectID, predicate: predicate,
                reviewStatus: status, sourceContent: "A synthetic source quotation.",
                presentation: KnowledgePresentation(sentence: sentence, label: predicate, accessibleLabel: sentence),
                validFrom: nil, validUntil: nil, endpointViews: endpointViews
            )
        }
        func viewValues(for edges: [RelationshipGraphEdge]) throws -> [String: String] {
            let ids = Set(edges.flatMap { [$0.subjectId, $0.objectId] }).sorted()
            let nodes = ids.map { id in
                RelationshipGraphNode(id: id, label: id == "alex" ? "Alex" : id == "robin" ? "Robin" : id, kind: "person")
            }
            let view = RelationshipGraphCanvasView(frame: CGRect(x: 0, y: 0, width: 390, height: 640))
            view.configure(snapshot: RelationshipGraphSnapshot(
                nodes: nodes, edges: edges, totalEdges: edges.count, truncated: false, focusId: "robin"
            ), selectedID: "robin", dark: false, reduceMotion: true)
            let elements = try XCTUnwrap(view.accessibilityElements as? [UIAccessibilityElement])
            return Dictionary(uniqueKeysWithValues: elements.compactMap { element in
                guard let label = element.accessibilityLabel else { return nil }
                return (label, element.accessibilityValue ?? "")
            })
        }

        func endpoint(_ id: String, _ focus: String, _ related: String, _ predicate: String,
                      _ count: Int, _ status: String, _ text: String) -> KnowledgeAssertionEndpointView {
            KnowledgeAssertionEndpointView(
                assertionId: id, semanticRevision: 1, focusEntityId: focus, relatedEntityId: related,
                direction: focus == "alex" ? "forward" : "inverse", subjectEntityId: "alex",
                predicate: predicate, objectEntityId: "robin", text: text, accessibilityText: text,
                evidenceCount: count, reviewStatus: status
            )
        }

        let spouse = makeEdge("active-spouse", "alex", "robin", "spouse_of", "confirmed",
            "Alex is the spouse of Robin",
            endpointViews: [endpoint("active-spouse", "alex", "robin", "spouse_of", 3, "confirmed", "Alex is the spouse of Robin"),
                           endpoint("active-spouse", "robin", "alex", "spouse_of", 3, "confirmed", "Robin is the spouse of Alex")])
        let former = makeEdge("former-spouse", "alex", "robin", "former_spouse_of", "unreviewed",
            "Alex was formerly married to Robin",
            endpointViews: [endpoint("former-spouse", "alex", "robin", "former_spouse_of", 1, "unreviewed", "Alex was formerly married to Robin"),
                           endpoint("former-spouse", "robin", "alex", "former_spouse_of", 1, "unreviewed", "Robin was formerly married to Alex")])
        let mixed = try viewValues(for: [spouse, former])
        XCTAssertTrue(mixed["Alex"]?.contains("Alex is the spouse of Robin, 3 evidence items, confirmed") == true)
        XCTAssertTrue(mixed["Alex"]?.contains("Alex was formerly married to Robin, 1 evidence item, needs review") == true)
        XCTAssertTrue(mixed["Robin"]?.contains("Robin is the spouse of Alex, 3 evidence items, confirmed") == true)
        XCTAssertTrue(mixed["Robin"]?.contains("Robin was formerly married to Alex, 1 evidence item, needs review") == true)

        let legacy = makeEdge("legacy-parent", "alex", "robin", "parent_of", "unreviewed",
            "Alex is the parent of Robin")
        let legacyValues = try viewValues(for: [legacy])
        for node in ["Alex", "Robin"] {
            let value = try XCTUnwrap(legacyValues[node])
            XCTAssertTrue(value.contains("Alex is the parent of Robin"))
            XCTAssertTrue(value.contains("source detail available"))
            XCTAssertTrue(value.contains("needs review"))
            XCTAssertFalse(value.contains("Robin is the child of Alex"), "Do not infer a legacy inverse")
            XCTAssertFalse(value.contains("evidence item"), "Do not infer a legacy evidence count")
        }

        let sameNeighbor = (0..<10).map { index in
            makeEdge("claim-\(index)", "alex", "robin", "spouse_of", "confirmed", "Recorded claim \(index)")
        }
        let sameNeighborValue = try XCTUnwrap(viewValues(for: sameNeighbor)["Alex"])
        XCTAssertTrue(sameNeighborValue.contains("Recorded claim 5"))
        XCTAssertTrue(sameNeighborValue.contains("4 more relationship facts"))
        XCTAssertFalse(sameNeighborValue.contains("Recorded claim 9"))

        let multipleNeighbors = (0..<7).map { index in
            makeEdge("neighbor-\(index)", "alex", "person-\(index)", "parent_of", "confirmed", "Relationship \(index)")
        }
        let multipleNeighborValue = try XCTUnwrap(viewValues(for: multipleNeighbors)["Alex"])
        for index in 0..<6 { XCTAssertTrue(multipleNeighborValue.contains("Relationship \(index)")) }
        XCTAssertTrue(multipleNeighborValue.contains("1 more relationship fact"))
        XCTAssertFalse(multipleNeighborValue.contains("Relationship 6"))
    }

    @MainActor
    func testGraphCanvasPansFromDotsAndBackgroundAndCancelsCleanly() throws {
        let view = RelationshipGraphCanvasView(frame: CGRect(x: 0, y: 0, width: 390, height: 640))
        let graph = RelationshipGraphFixture.snapshot()
        view.configure(snapshot: graph, selectedID: nil, dark: false, reduceMotion: true)
        let point = view.layout.positions[0]
        let screen = view.viewport.screen(point, size: view.bounds.size)
        let viewport = view.viewport
        view.configure(snapshot: graph, selectedID: view.layout.ids[0], dark: false, reduceMotion: true)
        XCTAssertEqual(view.viewport, viewport, "Selecting an item already in view leaves the camera alone")
        view.beginDrag(at: screen)
        view.drag(to: CGPoint(x: screen.x + 60, y: screen.y + 30))
        XCTAssertEqual(view.layout.positions[0], point, "Panning from a dot must not rearrange the graph")
        XCTAssertEqual(view.viewport.offset.x, viewport.offset.x + 60, accuracy: 0.001)
        XCTAssertEqual(view.viewport.offset.y, viewport.offset.y + 30, accuracy: 0.001)
        view.endDrag(cancelled: true)
        XCTAssertEqual(view.layout.positions[0], point)
        XCTAssertEqual(view.viewport, viewport)
        view.beginDrag(at: CGPoint(x: -100, y: -100))
        view.drag(to: CGPoint(x: -50, y: -60))
        XCTAssertEqual(view.viewport.offset.x, viewport.offset.x + 50, accuracy: 0.001)
        view.endDrag(cancelled: true)
        XCTAssertEqual(view.viewport, viewport)
        view.zoom(to: 1.8, anchor: CGPoint(x: 70, y: 90))
        let zoomed = view.viewport
        view.endDrag(cancelled: true)
        XCTAssertEqual(view.viewport, zoomed, "Starting a pinch without a pan must preserve the current viewport")
    }

    @MainActor
    func testGraphPanToPinchAndBackKeepsTheFingerAnchor() {
        let view = RelationshipGraphCanvasView(frame: CGRect(x: 0, y: 0, width: 390, height: 640))
        view.configure(snapshot: RelationshipGraphFixture.snapshot(), selectedID: nil, dark: false, reduceMotion: true)
        view.beginDrag(at: CGPoint(x: 20, y: 50))
        view.drag(to: CGPoint(x: 60, y: 70))
        let midpoint = CGPoint(x: 130, y: 200)
        let anchor = view.viewport.world(midpoint, size: view.bounds.size)
        view.beginPinch(at: midpoint)
        let movedMidpoint = CGPoint(x: 150, y: 220)
        view.changePinch(scale: 1.4, at: movedMidpoint)
        let pinched = view.viewport
        view.endDrag(cancelled: true, velocity: CGPoint(x: 800, y: 900))
        XCTAssertEqual(view.viewport, pinched, "Cancelling the one-finger pan cannot undo the pinch")
        let anchored = view.viewport.screen(anchor, size: view.bounds.size)
        XCTAssertEqual(anchored.x, movedMidpoint.x, accuracy: 0.001)
        XCTAssertEqual(anchored.y, movedMidpoint.y, accuracy: 0.001)
        let remainingFinger = CGPoint(x: 220, y: 250)
        view.endPinch(continuingPanAt: remainingFinger)
        view.drag(to: CGPoint(x: 230, y: 265))
        XCTAssertEqual(view.viewport.offset.x, pinched.offset.x + 10, accuracy: 0.001)
        XCTAssertEqual(view.viewport.offset.y, pinched.offset.y + 15, accuracy: 0.001)
        view.endDrag(cancelled: true)
        XCTAssertEqual(view.viewport, pinched)
    }

    @MainActor
    func testSecondFingerCannotPanBeforePinchRecognizes() {
        let view = RelationshipGraphCanvasView(frame: CGRect(x: 0, y: 0, width: 390, height: 640))
        view.configure(snapshot: RelationshipGraphFixture.snapshot(), selectedID: nil, dark: false, reduceMotion: true)
        view.handlePan(state: .began, at: CGPoint(x: 60, y: 100), touchCount: 1)
        view.handlePan(state: .changed, at: CGPoint(x: 70, y: 110), touchCount: 1)
        let panned = view.viewport
        let midpoint = CGPoint(x: 170, y: 220)
        view.handlePan(state: .changed, at: midpoint, touchCount: 2)
        XCTAssertEqual(view.viewport, panned, "A second finger cannot pan by its distance from the first")
        let anchor = panned.world(midpoint, size: view.bounds.size)
        view.beginPinch(at: midpoint, recognizerScale: 1.08)
        view.changePinch(scale: 1.08, at: midpoint)
        XCTAssertEqual(view.viewport.scale, panned.scale, accuracy: 0.001,
                       "Recognizing a pinch must not apply its threshold movement a second time")
        let moved = CGPoint(x: 175, y: 225)
        view.changePinch(scale: 1.62, at: moved)
        XCTAssertEqual(view.viewport.scale, panned.scale * 1.5, accuracy: 0.001)
        let screen = view.viewport.screen(anchor, size: view.bounds.size)
        XCTAssertEqual(screen.x, moved.x, accuracy: 0.001)
        XCTAssertEqual(screen.y, moved.y, accuracy: 0.001)
        view.endPinch(continuingPanAt: CGPoint(x: 260, y: 310))
        let pinched = view.viewport
        view.handlePan(state: .changed, at: CGPoint(x: 264, y: 316), touchCount: 1)
        XCTAssertEqual(view.viewport.offset.x, pinched.offset.x + 4, accuracy: 0.001)
        XCTAssertEqual(view.viewport.offset.y, pinched.offset.y + 6, accuracy: 0.001)
        view.handlePan(state: .ended, at: .zero, touchCount: 0)
    }

    @MainActor
    func testUnrecognizedPinchDoesNotInterruptPanAndTouchCountChangesReanchor() {
        let view = RelationshipGraphCanvasView(frame: CGRect(x: 0, y: 0, width: 390, height: 640))
        view.configure(snapshot: RelationshipGraphFixture.snapshot(), selectedID: nil, dark: false, reduceMotion: true)
        view.handlePan(state: .began, at: CGPoint(x: 20, y: 50), touchCount: 1)
        view.endPinch() // UIKit sends .failed even when no pinch began.
        let start = view.viewport
        view.handlePan(state: .changed, at: CGPoint(x: 30, y: 70), touchCount: 1)
        XCTAssertEqual(view.viewport.offset.x, start.offset.x + 10, accuracy: 0.001)
        XCTAssertEqual(view.viewport.offset.y, start.offset.y + 20, accuracy: 0.001)
        let panned = view.viewport
        view.handlePan(state: .changed, at: CGPoint(x: 130, y: 170), touchCount: 2)
        view.handlePan(state: .changed, at: CGPoint(x: 230, y: 270), touchCount: 1)
        XCTAssertEqual(view.viewport, panned, "Lifting a finger changes the midpoint without moving the map")
        view.handlePan(state: .changed, at: CGPoint(x: 235, y: 275), touchCount: 1)
        XCTAssertEqual(view.viewport.offset.x, panned.offset.x + 5, accuracy: 0.001)
        XCTAssertEqual(view.viewport.offset.y, panned.offset.y + 5, accuracy: 0.001)
        view.handlePan(state: .ended, at: .zero, touchCount: 0)
    }

    @MainActor
    func testOffCenterPinchKeepsItsAnchorAtBothZoomLimits() {
        let view = RelationshipGraphCanvasView(frame: CGRect(x: 0, y: 0, width: 390, height: 640))
        view.configure(snapshot: RelationshipGraphFixture.snapshot(), selectedID: nil, dark: false, reduceMotion: true)
        let midpoint = CGPoint(x: 67, y: 493)
        let anchor = view.viewport.world(midpoint, size: view.bounds.size)
        view.beginPinch(at: midpoint)
        for scale: CGFloat in [100, 0.001, 1.2, 0.8] {
            view.changePinch(scale: scale, at: midpoint)
            let screen = view.viewport.screen(anchor, size: view.bounds.size)
            XCTAssertEqual(screen.x, midpoint.x, accuracy: 0.001)
            XCTAssertEqual(screen.y, midpoint.y, accuracy: 0.001)
        }
        view.endPinch()
    }

    @MainActor
    func testGraphControlsAndSelectionCannotMoveCameraDuringPan() {
        let view = RelationshipGraphCanvasView(frame: CGRect(x: 0, y: 0, width: 390, height: 640))
        let graph = RelationshipGraphFixture.snapshot()
        view.configure(snapshot: graph, selectedID: nil, dark: false, reduceMotion: true)
        let positions = view.layout.positions
        view.beginDrag(at: CGPoint(x: 10, y: 10))
        view.drag(to: CGPoint(x: 80, y: 90))
        let panned = view.viewport
        view.insets = UIEdgeInsets(top: 200, left: 0, bottom: 300, right: 0)
        view.configure(snapshot: graph, selectedID: "node-0", dark: false, reduceMotion: true)
        XCTAssertEqual(view.viewport, panned)
        XCTAssertEqual(view.layout.positions, positions)
        view.drag(to: CGPoint(x: 90, y: 95))
        XCTAssertEqual(view.viewport.offset.x, panned.offset.x + 10, accuracy: 0.001)
        XCTAssertEqual(view.viewport.offset.y, panned.offset.y + 5, accuracy: 0.001)
        view.endDrag(cancelled: false)
    }

    @MainActor
    func testGraphPhysicsPauseDuringPanAndPinchAfterTopologyRefresh() async throws {
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 390, height: 640))
        let controller = UIViewController()
        window.rootViewController = controller
        let view = RelationshipGraphCanvasView(frame: window.bounds)
        controller.view.addSubview(view)
        window.isHidden = false
        defer { window.isHidden = true; view.removeFromSuperview() }
        var graph = RelationshipGraphFixture.snapshot()
        view.configure(snapshot: graph, selectedID: nil, dark: false, reduceMotion: false)
        view.beginDrag(at: CGPoint(x: 20, y: 50))
        graph.edges.append(RelationshipGraphFixture.edge("new-link", from: "node-7", to: "node-15"))
        view.configure(snapshot: graph, selectedID: nil, dark: false, reduceMotion: false)
        let positions = view.layout.positions
        XCTAssertFalse(view.layout.isSettled, "A new connection wakes the layout")
        try await Task.sleep(for: .milliseconds(100))
        XCTAssertEqual(view.layout.positions, positions, "Layout forces cannot compete with a finger pan")
        view.beginPinch(at: CGPoint(x: 130, y: 200))
        view.endDrag(cancelled: true)
        view.changePinch(scale: 1.3, at: CGPoint(x: 140, y: 210))
        try await Task.sleep(for: .milliseconds(100))
        XCTAssertEqual(view.layout.positions, positions, "Layout forces cannot move the pinch anchor")
        view.endPinch()
    }

    @MainActor
    func testGraphCanvasSelectionRefreshAndResizeKeepTheMapStill() throws {
        let view = RelationshipGraphCanvasView(frame: CGRect(x: 0, y: 0, width: 393, height: 620))
        var graph = RelationshipGraphFixture.snapshot(count: 60)
        view.configure(snapshot: graph, selectedID: nil, dark: false, reduceMotion: true)
        view.layoutIfNeeded()
        let positions = view.layout.positions
        view.beginDrag(at: CGPoint(x: 2, y: 2))
        view.drag(to: CGPoint(x: 22, y: 14))
        view.endDrag(cancelled: false)
        XCTAssertEqual(view.layout.positions, positions)
        let panned = view.viewport
        view.configure(snapshot: graph, selectedID: "node-0", dark: false, reduceMotion: true)
        XCTAssertEqual(view.layout.positions, positions, "Selecting never rearranges the map")
        let refreshed = graph.edges.removeLast()
        graph.edges.append(RelationshipGraphFixture.edge("refreshed-evidence", from: refreshed.subjectId, to: refreshed.objectId))
        view.configure(snapshot: graph, selectedID: "node-0", dark: true, reduceMotion: true)
        XCTAssertEqual(view.layout.positions, positions, "An evidence refresh with the same items keeps them where they are")
        XCTAssertEqual(view.viewport, panned)
        let screenBefore = view.viewport.screen(positions[0], size: view.bounds.size)
        view.frame.size.height -= 65
        view.layoutIfNeeded()
        let screenAfter = view.viewport.screen(positions[0], size: view.bounds.size)
        XCTAssertEqual(screenAfter.x, screenBefore.x, accuracy: 0.001, "Resizing must not shift map targets")
        XCTAssertEqual(screenAfter.y, screenBefore.y, accuracy: 0.001)
    }

    @MainActor
    func testReducedMotionConnectionStillRegroupsWhileKeepingSelectionAndCamera() async throws {
        let view = RelationshipGraphCanvasView(frame: CGRect(x: 0, y: 0, width: 393, height: 620))
        var graph = RelationshipGraphFixture.snapshot()
        view.configure(snapshot: graph, selectedID: "node-7", dark: false, reduceMotion: true)
        try await waitForGraphPreparation(view)
        view.layoutIfNeeded()
        view.beginDrag(at: CGPoint(x: 2, y: 2))
        view.drag(to: CGPoint(x: 22, y: 14)); view.endDrag(cancelled: false)
        let camera = view.viewport
        func gap() -> CGFloat {
            let a = view.layout.position(of: "node-7")!, b = view.layout.position(of: "node-15")!
            return hypot(a.x - b.x, a.y - b.y)
        }
        let before = gap()
        graph.edges.append(RelationshipGraphFixture.edge("new-connection", from: "node-7", to: "node-15"))
        view.configure(snapshot: graph, selectedID: "node-7", dark: false, reduceMotion: true)
        try await waitForGraphPreparation(view)
        XCTAssertLessThan(gap(), before, "Reduce Motion must not freeze a new connection's geometry")
        XCTAssertEqual(view.selectedID, "node-7")
        XCTAssertEqual(view.viewport, camera)
        XCTAssertTrue(view.layout.isSettled, "The new layout appears without animated settling")
    }

    @MainActor
    func testGraphCanvasConnectGestureReportsBothEnds() throws {
        let view = RelationshipGraphCanvasView(frame: CGRect(x: 0, y: 0, width: 390, height: 640))
        let graph = RelationshipGraphFixture.snapshot()
        view.configure(snapshot: graph, selectedID: nil, dark: false, reduceMotion: true)
        var connected: (String, String?)?
        view.onConnect = { connected = ($0, $1) }
        let ids = view.layout.ids
        let from = view.viewport.screen(view.layout.positions[0], size: view.bounds.size)
        let to = view.viewport.screen(view.layout.positions[ids.count - 1], size: view.bounds.size)
        view.beginConnect(from: ids[0], at: from)
        view.moveConnect(to: CGPoint(x: from.x + 20, y: from.y + 20))
        view.endConnect(cancelled: false)
        XCTAssertNil(connected, "A thread let go close to its own item is a change of mind")
        view.beginConnect(from: ids[0], at: from)
        view.moveConnect(to: CGPoint(x: -300, y: -300))
        XCTAssertTrue(view.connectWouldCreate)
        view.endConnect(cancelled: true)
        XCTAssertNil(connected, "A cancelled drag connects nothing")
        view.beginConnect(from: ids[0], at: from)
        view.moveConnect(to: CGPoint(x: -300, y: -300))
        view.endConnect(cancelled: false)
        let created = try XCTUnwrap(connected, "Let go on open canvas, far out, starts a new item")
        XCTAssertEqual(created.0, ids[0])
        XCTAssertNil(created.1)
        connected = nil
        view.beginConnect(from: ids[0], at: from)
        view.moveConnect(to: from)
        XCTAssertNil(view.connectTargetID, "An item cannot be connected to itself")
        view.moveConnect(to: to)
        XCTAssertEqual(view.connectTargetID, view.hitNode(at: to, slop: 26, excluding: ids[0]))
        let target = view.connectTargetID
        view.endConnect(cancelled: false)
        XCTAssertEqual(connected?.0, ids[0])
        XCTAssertEqual(connected.flatMap { $0.1 }, target)
        XCTAssertNil(view.connectSourceID)
    }

    @MainActor
    func testForceGraphScreenLightDarkDenseAndAccessibleSnapshots() async throws {
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        for (name, scheme, count, size) in [
            ("light", ColorScheme.light, 18, DynamicTypeSize.large),
            ("dark", ColorScheme.dark, 18, DynamicTypeSize.large),
            ("selected", ColorScheme.light, 18, DynamicTypeSize.large),
            ("islands", ColorScheme.light, 18, DynamicTypeSize.large),
            ("dense", ColorScheme.dark, 200, DynamicTypeSize.large),
            ("dense-selected", ColorScheme.dark, 200, DynamicTypeSize.large),
            ("accessible", ColorScheme.light, 18, DynamicTypeSize.accessibility3),
            ("accessible-selected", ColorScheme.light, 18, DynamicTypeSize.accessibility3),
            ("empty", ColorScheme.light, 0, DynamicTypeSize.large)
        ] {
            let fixture = RelationshipGraphFixture.snapshot(count: count)
            let snapshot = RelationshipGraphSnapshot(nodes: fixture.nodes, edges: name == "islands" ? Array(fixture.edges.prefix(4)) : fixture.edges, totalEdges: fixture.totalEdges, truncated: name == "islands", focusId: name == "dense-selected" ? "node-4" : name.contains("selected") ? "node-0" : nil)
            StubURLProtocol.prime([.success(status: 200, body: try JSONEncoder().encode(snapshot))])
            let model = AppModel(apiClient: makeClient())
            let window = UIWindow(windowScene: scene)
            window.frame = CGRect(x: 0, y: 0, width: 393, height: 852)
            window.overrideUserInterfaceStyle = scheme == .light ? .light : .dark
            window.rootViewController = UIHostingController(rootView:
                NavigationStack { RelationshipGraphScreen() }.environment(model)
                    .environment(\.colorScheme, scheme).environment(\.dynamicTypeSize, size))
            window.isHidden = false
            defer { window.isHidden = true; window.rootViewController = nil }
            try await Task.sleep(for: .milliseconds(500))
            window.layoutIfNeeded()
            let image = UIGraphicsImageRenderer(bounds: window.bounds).image { _ in
                window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
            }
            let attachment = XCTAttachment(image: image)
            attachment.name = "force-graph-\(name)"; attachment.lifetime = .keepAlways; add(attachment)
            XCTAssertEqual(StubURLProtocol.attempts, ["GET"])
        }
    }

    @MainActor
    func testGraphScreenOpensOnAnItemWithItsCard() async throws {
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        for scheme in [ColorScheme.light, .dark] {
            let all = RelationshipGraphFixture.snapshot()
            let local = RelationshipGraphSnapshot(nodes: all.nodes, edges: all.edges, totalEdges: all.totalEdges, truncated: false, focusId: "node-2")
            StubURLProtocol.prime([
                .success(status: 200, body: try JSONEncoder().encode(all)),
                .success(status: 200, body: try JSONEncoder().encode(local)),
            ])
            let model = AppModel(apiClient: makeClient())
            let window = UIWindow(windowScene: scene)
            window.frame = CGRect(x: 0, y: 0, width: 393, height: 852)
            window.overrideUserInterfaceStyle = scheme == .light ? .light : .dark
            window.rootViewController = UIHostingController(rootView:
                NavigationStack { RelationshipGraphScreen(entityID: "node-2") }.environment(model)
                    .environment(\.colorScheme, scheme))
            window.isHidden = false
            defer { window.isHidden = true; window.rootViewController = nil }
            try await Task.sleep(for: .milliseconds(1200))
            window.layoutIfNeeded()
            XCTAssertEqual(StubURLProtocol.attempts, ["GET", "GET"], "The whole map, then the item's own neighbourhood")
            let image = UIGraphicsImageRenderer(bounds: window.bounds).image { _ in
                window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
            }
            let attachment = XCTAttachment(image: image)
            attachment.name = "graph-item-card-\(scheme == .light ? "light" : "dark")"; attachment.lifetime = .keepAlways; add(attachment)
        }
    }

    @MainActor
    func testGraphManagementScreensInBothAppearances() async throws {
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        let fixture = RelationshipGraphFixture.snapshot()
        let graph = RelationshipGraphSnapshot(nodes: fixture.nodes, edges: Array(fixture.edges.prefix(4)), totalEdges: 20, truncated: true, focusId: nil)
        let source = try XCTUnwrap(graph.nodes.first)
        for scheme in [ColorScheme.light, .dark] {
            let model = AppModel(apiClient: makeClient())
            for (name, content) in [
                ("groups", AnyView(GraphGroupsSheet(graph: graph, focus: { _ in }, saved: { _ in }))),
                ("connect", AnyView(GraphConnectSheet(source: source, graph: graph, saved: { _ in }))),
                ("quick-connect", AnyView(GraphQuickConnectSheet(draft: GraphConnectionDraft(first: source, second: graph.nodes[1]), saved: { _ in }))),
                ("quick-connect-new", AnyView(GraphQuickConnectSheet(draft: GraphConnectionDraft(first: source, second: nil), saved: { _ in }))),
                ("editor", AnyView(KnowledgeConnectionEditor(selected: source.entity, initialObject: graph.nodes[1].entity, candidates: [], didSave: {})))
            ] {
                let window = UIWindow(windowScene: scene)
                window.frame = CGRect(x: 0, y: 0, width: 393, height: 852)
                window.overrideUserInterfaceStyle = scheme == .light ? .light : .dark
                window.rootViewController = UIHostingController(rootView: NavigationStack { content }.environment(model).environment(\.colorScheme, scheme))
                window.isHidden = false
                defer { window.isHidden = true; window.rootViewController = nil }
                try await Task.sleep(for: .milliseconds(350))
                window.layoutIfNeeded()
                let image = UIGraphicsImageRenderer(bounds: window.bounds).image { _ in window.drawHierarchy(in: window.bounds, afterScreenUpdates: true) }
                let attachment = XCTAttachment(image: image); attachment.name = "graph-management-\(name)-\(scheme)"; attachment.lifetime = .keepAlways; add(attachment)
            }
        }
    }

    @MainActor
    func testPeopleConnectionsStartsWithChoiceNotInventedDirectoryEdges() async throws {
        let people = PeopleMapFixture.relations.compactMap { relation -> PersonSummary? in
            guard let id = relation.otherContactId else { return nil }
            return PersonSummary(id: id, name: relation.otherLabel, initials: relation.otherInitials,
                relationship: "", group: "family", groupLabel: "Family", trust: "known",
                location: nil, factCount: 1, birthday: nil, birthdayDaysUntil: nil, lastContact: nil)
        }
        var seen = Set<String>()
        let response = PersonDirectoryResponse(generatedAt: "2026-09-06", people: people.filter { seen.insert($0.id).inserted })
        StubURLProtocol.prime([.success(status: 200, body: try JSONEncoder().encode(response))])
        let model = AppModel(apiClient: makeClient())
        await model.loadPeople()
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        for size in [DynamicTypeSize.large, .accessibility3] {
            let window = UIWindow(windowScene: scene)
            window.frame = CGRect(x: 0, y: 0, width: 393, height: 852)
            window.overrideUserInterfaceStyle = .light
            window.rootViewController = UIHostingController(rootView:
                NavigationStack { PeopleView() }.environment(model)
                    .environment(\.colorScheme, .light).environment(\.dynamicTypeSize, size))
            window.isHidden = false
            defer { window.isHidden = true; window.rootViewController = nil }
            try await Task.sleep(for: .milliseconds(350))
            window.layoutIfNeeded()
            let image = UIGraphicsImageRenderer(bounds: window.bounds).image { _ in
                window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
            }
            let attachment = XCTAttachment(image: image)
            attachment.name = "people-chooser-\(size)"
            attachment.lifetime = .keepAlways
            add(attachment)
        }
        XCTAssertTrue(model.peopleLoaded)
        XCTAssertTrue(model.personCards.isEmpty, "A directory category must not imply a connection or eagerly fetch every person")
        XCTAssertEqual(StubURLProtocol.attempts, ["GET"])
    }

    @MainActor
    func testPersonTreeAndBirthdayEditorSnapshots() async throws {
        let card = PeopleMapFixture.card(relations: PeopleMapFixture.relations)
        StubURLProtocol.prime([.success(status: 200, body: try JSONEncoder().encode(card))])
        let model = AppModel(apiClient: makeClient())
        await model.loadPersonCard(id: card.id)
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        for scheme in [ColorScheme.light, .dark] {
            for editor in [false, true] {
                let window = UIWindow(windowScene: scene)
                window.frame = CGRect(x: 0, y: 0, width: 393, height: 852)
                window.overrideUserInterfaceStyle = scheme == .light ? .light : .dark
                window.rootViewController = UIHostingController(rootView:
                    NavigationStack {
                        if editor {
                            OccasionEditor(personId: card.id, occasion: PersonOccasion(id: "date", kind: "birthday", label: "", month: 3, day: 18, year: 1985, notes: "Gift ideas", quarantined: false, leadDays: 14))
                        } else {
                            ScrollView { PersonConnectionOutline(personId: card.id, ancestors: [card.id]).padding(16) }.navigationTitle("Connections")
                        }
                    }.environment(model).environment(\.colorScheme, scheme))
                window.isHidden = false
                defer { window.isHidden = true; window.rootViewController = nil }
                try await Task.sleep(for: .milliseconds(350))
                window.layoutIfNeeded()
                let image = UIGraphicsImageRenderer(bounds: window.bounds).image { _ in
                    window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
                }
                let attachment = XCTAttachment(image: image)
                attachment.name = "person-\(editor ? "birthday" : "tree")-\(scheme)"
                attachment.lifetime = .keepAlways
                add(attachment)
            }
        }
        XCTAssertEqual(StubURLProtocol.attempts, ["GET"])
    }

    @MainActor
    func testPeopleConnectionMapLightDarkCompactAndLargeTextSnapshots() async throws {
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        for (name, scheme, width, size, count) in [
            ("light", ColorScheme.light, CGFloat(393), DynamicTypeSize.large, 7),
            ("dark", ColorScheme.dark, CGFloat(393), DynamicTypeSize.large, 7),
            ("compact", ColorScheme.light, CGFloat(320), DynamicTypeSize.large, 7),
            ("accessible", ColorScheme.light, CGFloat(393), DynamicTypeSize.accessibility3, 7),
            ("empty", ColorScheme.light, CGFloat(393), DynamicTypeSize.large, 0)
        ] {
            let window = UIWindow(windowScene: scene)
            window.frame = CGRect(x: 0, y: 0, width: width, height: 852)
            window.overrideUserInterfaceStyle = scheme == .light ? .light : .dark
            let content = NavigationStack {
                ScrollView {
                    PeopleConnectionMap(card: PeopleMapFixture.card(relations: Array(PeopleMapFixture.relations.prefix(count))),
                        open: { _ in }, inspect: { _ in }).padding(16)
                }
                .navigationTitle("People")
                .assistantSubmenuChrome()
            }.environment(\.colorScheme, scheme).environment(\.dynamicTypeSize, size)
            window.rootViewController = UIHostingController(rootView: content)
            window.isHidden = false
            defer { window.isHidden = true; window.rootViewController = nil }
            try await Task.sleep(for: .milliseconds(350))
            window.layoutIfNeeded()
            let image = UIGraphicsImageRenderer(bounds: window.bounds).image { _ in
                window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
            }
            let attachment = XCTAttachment(image: image)
            attachment.name = "people-map-\(name)"
            attachment.lifetime = .keepAlways
            add(attachment)
        }
    }

    @MainActor
    func testGoalEditorUsesSharedCanvasInBothAppearances() async throws {
        let goal = GoalRecord(
            id: "preview", title: "Plan the weekend", description: "Keep the plan flexible.",
            status: "active", priority: 3, progress: "Gathering options", nextAction: "Compare travel times",
            targetDate: nil, createdAt: "2026-09-06", updatedAt: "2026-09-06", archivedAt: nil,
            mirrorToPrimary: false, autonomy: false, taintedOrigin: false
        )
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        for scheme in [ColorScheme.light, .dark] {
            for editing in [false, true] {
                let window = UIWindow(windowScene: scene)
                window.frame = CGRect(x: 0, y: 0, width: 393, height: 852)
                window.overrideUserInterfaceStyle = scheme == .light ? .light : .dark
                let content = NavigationStack {
                    GoalEditor(goal: editing ? goal : nil)
                }
                .environment(AppModel(apiClient: makeClient()))
                .environment(\.colorScheme, scheme)
                window.rootViewController = UIHostingController(rootView: content)
                window.isHidden = false
                defer {
                    window.isHidden = true
                    window.rootViewController = nil
                }
                try await Task.sleep(for: .milliseconds(350))
                window.layoutIfNeeded()
                let image = UIGraphicsImageRenderer(bounds: window.bounds).image { _ in
                    window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
                }
                let attachment = XCTAttachment(image: image)
                attachment.name = "goal-\(editing ? "edit" : "new")-\(scheme == .light ? "light" : "dark")"
                attachment.lifetime = .keepAlways
                add(attachment)

                // The exposed gutter must be our canvas, not UIKit's gray
                // grouped-form background. Sample away from glass controls.
                let cgImage = try XCTUnwrap(image.cgImage)
                var pixels = [UInt8](repeating: 0, count: cgImage.width * cgImage.height * 4)
                let context = try XCTUnwrap(CGContext(
                    data: &pixels, width: cgImage.width, height: cgImage.height,
                    bitsPerComponent: 8, bytesPerRow: cgImage.width * 4,
                    space: CGColorSpace(name: CGColorSpace.sRGB)!,
                    bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
                ))
                context.draw(cgImage, in: CGRect(x: 0, y: 0, width: cgImage.width, height: cgImage.height))
                let offset = (cgImage.height / 2 * cgImage.width + Int(2 * image.scale)) * 4
                // AssistantTheme.canvas / canvasDark from the Figma tokens.
                let expected = scheme == .light ? [244, 245, 241] : [24, 31, 26]
                for channel in 0..<3 {
                    XCTAssertEqual(Double(pixels[offset + channel]), Double(expected[channel]), accuracy: 2)
                }
            }
        }
    }

    @MainActor
    func testSituationPackLightAndDarkSnapshots() async throws {
        let data = Data("""
        {"packs":[{"id":"pack","title":"Soccer weekend","version":3,"archived":false,"updatedAt":"2026-09-06T12:00:00Z",
        "data":{"items":[{"id":"ride","title":"Confirm ride","details":"Share the arrival time once confirmed.","lane":"i_owe","dependsOn":[],"source":null,"snapshot":null,"needsReview":true}],"decisions":[]},"changes":[],"affectedIds":["ride"]}],"sources":[]}
        """.utf8)
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        for scheme in [ColorScheme.light, .dark] {
            for screen in ["list", "detail", "form", "unavailable"] {
                StubURLProtocol.prime([screen == "unavailable"
                    ? .success(status: 404, body: Data(#"{"error":"not found"}"#.utf8))
                    : .success(status: 200, body: data)])
                let model = AppModel(apiClient: makeClient())
                let window = UIWindow(windowScene: scene)
                window.frame = CGRect(x: 0, y: 0, width: 393, height: 852)
                window.overrideUserInterfaceStyle = scheme == .light ? .light : .dark
                let content = NavigationStack {
                    if screen == "detail" {
                        SituationPackDetail(packId: "pack")
                    } else if screen == "form" {
                        AssistantForm {
                            Section("Item") {
                                TextField("Title", text: .constant("Confirm ride"))
                                TextField("Notes", text: .constant("Share the arrival time"))
                            }
                            Button("Save") {}
                        }.navigationTitle("Linked item").navigationBarTitleDisplayMode(.inline)
                    } else {
                        SituationPacksView()
                    }
                }
                .environment(model)
                .environment(\.colorScheme, scheme)
                window.rootViewController = UIHostingController(rootView: content)
                window.isHidden = false
                try await Task.sleep(for: .milliseconds(350))
                window.layoutIfNeeded()
                let image = UIGraphicsImageRenderer(bounds: window.bounds).image { _ in
                    window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
                }
                let attachment = XCTAttachment(image: image)
                attachment.name = "situation-\(screen)-\(scheme == .light ? "light" : "dark")"
                attachment.lifetime = .keepAlways
                add(attachment)
                window.isHidden = true
                window.rootViewController = nil
            }
        }
    }

    @MainActor
    func testEvidenceRefreshReloadsCurrentPersonAndInvalidatesOtherDossiers() async {
        func card(_ id: String, name: String) -> Data {
            Data("""
            {"id":"\(id)","name":"\(name)","initials":"AR","relationship":"Family",
             "group":"family","groupLabel":"Family","trust":"known","howWeMet":[],
             "relations":[],"connections":[],"events":[],"eventsAreRecent":true,"factCount":0}
            """.utf8)
        }
        StubURLProtocol.prime([
            .success(status: 200, body: card("alex", name: "Alex")),
            .success(status: 200, body: card("robin", name: "Robin")),
            .success(status: 200, body: card("robin", name: "Robin refreshed"))
        ])
        let model = AppModel(apiClient: makeClient())
        await model.loadPersonCard(id: "alex")
        await model.loadPersonCard(id: "robin")
        XCTAssertEqual(model.personCards.count, 2)
        await model.refreshPersonEvidence(id: "robin")
        XCTAssertNil(model.personCards["alex"], "Back navigation must not reuse stale evidence")
        XCTAssertEqual(model.personCards["robin"]?.name, "Robin refreshed")
        XCTAssertEqual(StubURLProtocol.attempts, ["GET", "GET", "GET"])
    }

    func testBirthdayEditUsesPatchAndRejectsFailedSave() async throws {
        let mutation = OccasionMutation(kind: "birthday", label: "", month: "2", day: "29", year: "", leadDays: "3", notes: "")
        StubURLProtocol.prime([.success(status: 200, body: Data(#"{"ok":true}"#.utf8))])
        try await makeClient().updateOccasion(id: "birthday", occasion: mutation)
        XCTAssertEqual(StubURLProtocol.attempts, ["PATCH"])
        StubURLProtocol.prime([.success(status: 400, body: Data(#"{"error":"That date does not exist."}"#.utf8))])
        do {
            try await makeClient().updateOccasion(id: "birthday", occasion: mutation)
            XCTFail("A rejected edit must not report success")
        } catch { XCTAssertEqual(StubURLProtocol.attempts, ["PATCH"]) }
    }

    @MainActor
    func testRemovingRelationshipRequiresServerSuccess() async {
        StubURLProtocol.prime([.success(status: 404, body: Data(#"{"error":"relationship not found"}"#.utf8))])
        let model = AppModel(apiClient: makeClient())
        let failed = await model.removeKnowledgeRelation(id: "missing")
        XCTAssertFalse(failed)
        XCTAssertEqual(StubURLProtocol.attempts, ["DELETE"])
        XCTAssertNotNil(model.errorMessage)

        StubURLProtocol.prime([.success(status: 200, body: Data(#"{"ok":false}"#.utf8))])
        let refused = await model.removeKnowledgeRelation(id: "claim")
        XCTAssertFalse(refused)

        StubURLProtocol.prime([.success(status: 200, body: Data(#"{"ok":true}"#.utf8))])
        let removed = await model.removeKnowledgeRelation(id: "claim")
        XCTAssertTrue(removed)
        XCTAssertEqual(StubURLProtocol.attempts, ["DELETE"])
    }

    @MainActor
    func testPackDiscussionPreparesADraftWithoutSendingOrCallingTheServer() {
        StubURLProtocol.prime([])
        let model = AppModel(apiClient: makeClient())
        model.discussSituationPack(id: "test-pack-id")
        XCTAssertTrue(model.packDiscussionDraft?.contains("test-pack-id") == true)
        XCTAssertFalse(model.isSending)
        XCTAssertTrue(model.messages.isEmpty)
        XCTAssertTrue(StubURLProtocol.attempts.isEmpty)
        XCTAssertNotNil(model.consumePackDiscussionDraft())
        XCTAssertNil(model.packDiscussionDraft)
        XCTAssertNil(model.restorableDraft)
    }
    @MainActor
    func testAcceptedApprovalAndDenialUpdateChatEvenWhenInboxRefreshFails() async {
        for decision in ["approved", "denied"] {
            StubURLProtocol.prime([
                .success(status: 200, body: Data(#"{"ok":true,"taskId":"t1","toolCallId":"tc1","approvalId":"a1"}"#.utf8)),
                .success(status: 401, body: Data())
            ])
            let model = AppModel(apiClient: makeClient(), initialMessages: [.init(id: "summary", role: .assistant,
                parts: [.init(type: "approval-summary", purpose: "Test action", approvalCount: 1,
                    approvalIds: ["a1"])])])
            let accepted = await model.decideApproval(id: "a1", decision: decision)
            XCTAssertTrue(accepted)
            XCTAssertEqual(model.messages[0].approvalSummary?.pendingCount, 0)
            XCTAssertEqual(model.messages[0].approvalSummary?.outcomes.first?.status, decision)
            await model.settleApprovalReconciliation()
            XCTAssertEqual(StubURLProtocol.attempts, ["POST", "GET"])
        }
    }

    @MainActor
    func testFailedApprovalRequestDoesNotSettleTheChatCard() async {
        for response in [
            StubURLProtocol.Outcome.failure(URLError(.timedOut)),
            .success(status: 200, body: Data(#"{"ok":false,"taskId":"t1","toolCallId":"tc1","approvalId":"a1"}"#.utf8))
        ] {
            StubURLProtocol.prime([response])
            let pending = ChatMessage(id: "summary", role: .assistant,
                parts: [.init(type: "approval-summary", purpose: "Test action", approvalCount: 1,
                    approvalIds: ["a1"])])
            let model = AppModel(apiClient: makeClient(), initialMessages: [pending])
            let accepted = await model.decideApproval(id: "a1", decision: "approved")
            XCTAssertFalse(accepted)
            XCTAssertEqual(model.messages, [pending])
            XCTAssertNotNil(model.errorMessage)
            XCTAssertEqual(StubURLProtocol.attempts, ["POST"])
        }
    }

    private func pendingApproval(id: String = "a1", summary: String = "Send the note") -> PendingApproval {
        PendingApproval(
            approval: ApprovalRecord(
                id: id, taskId: "t-\(id)", shortCode: "A1", summary: summary, payload: .object([:]),
                resolutionPayload: nil, status: "pending", requestedAt: "2026-10-02T10:00:00Z",
                resolvedAt: nil, resolvedVia: nil, expiresAt: "2026-10-03T10:00:00Z"),
            taskType: "chat_turn", taskTrust: "owner", toolName: "gmail.send", decision: .null)
    }

    private func overviewBody(pending: [PendingApproval]) throws -> Data {
        try JSONEncoder().encode(OverviewResponse(
            generatedAt: "2026-10-02",
            activity: ActivityList(items: [], archivedCount: 0),
            goals: GoalsDashboard(items: [], archivedCount: 0),
            approvals: ApprovalInbox(pending: pending, resolved: []),
            documents: DocumentsOverview(documents: [], stats: DocumentStats(total: 0, ready: 0, pending: 0, chunks: 0),
                primaryConversationId: "test")))
    }

    /// The control is done when the server says yes. The inbox, the chat's
    /// decision cards and (for a standing approval) Settings catch up behind
    /// it — they used to be awaited in front of the owner, which held every
    /// button disabled for two more round-trips.
    @MainActor
    func testApprovalReturnsAsSoonAsTheServerAcceptsIt() async throws {
        let overview = "/api/mobile/v1/overview"
        let reading = expectation(description: "The inbox response is held")
        let returned = expectation(description: "The decision finished before the inbox response")
        StubURLProtocol.prime([
            .success(status: 200, body: Data(#"{"ok":true,"taskId":"t1","toolCallId":"tc1","approvalId":"a1"}"#.utf8))
        ], paths: [overview: [.held(status: 200, body: try overviewBody(pending: []), didHold: reading)]])
        let model = AppModel(apiClient: makeClient())
        let approval = Task {
            let accepted = await model.decideApproval(id: "a1", decision: "approved")
            returned.fulfill()
            return accepted
        }

        // Both events must happen while the inbox is blocked, in either order.
        // Release before joining even if the expectation times out.
        await fulfillment(of: [reading, returned], timeout: 15)
        XCTAssertTrue(StubURLProtocol.isHoldingResponse(path: overview))
        StubURLProtocol.releaseHeldResponse(path: overview)
        let accepted = await approval.value
        XCTAssertTrue(accepted)
        await model.settleApprovalReconciliation()
        XCTAssertEqual(StubURLProtocol.attempts, ["POST", "GET"], "The re-read still happens, just not in front of the control")
    }

    @MainActor
    func testStandingApprovalDoesNotWaitOnTheWorkspaceRead() async throws {
        let workspacePath = "/api/mobile/v1/workspace"
        StubURLProtocol.prime([
            .success(status: 200, body: Data(#"{"ok":true,"taskId":"t1","toolCallId":"tc1","approvalId":"a1"}"#.utf8))
        ], paths: [workspacePath: [.held(status: 401, body: Data())]])
        let model = AppModel(apiClient: makeClient())
        let approval = Task { await model.approveAndRemember(id: "a1") }
        defer { StubURLProtocol.releaseHeldResponse(path: workspacePath) }

        // This is a bounded test deadline, not a performance threshold. The
        // workspace response stays held until the approval itself completes.
        let deadline = ContinuousClock.now + .seconds(5)
        while !StubURLProtocol.isHoldingResponse(path: workspacePath), ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(10))
        }
        guard StubURLProtocol.isHoldingResponse(path: workspacePath) else {
            approval.cancel()
            XCTFail("The workspace read did not reach its held response before the test deadline")
            return
        }

        enum ApprovalCompletion: Sendable {
            case completed(Bool)
            case deadline
        }
        let remaining = deadline - ContinuousClock.now
        let completion = await withTaskGroup(of: ApprovalCompletion.self) { group in
            group.addTask { .completed(await approval.value) }
            group.addTask {
                try? await Task.sleep(for: remaining)
                return .deadline
            }
            let first = await group.next() ?? .deadline
            if case .deadline = first {
                // Release before the group joins its approval waiter so a
                // regression cannot leave this test hanging.
                StubURLProtocol.releaseHeldResponse(path: workspacePath)
            }
            group.cancelAll()
            return first
        }

        switch completion {
        case .completed(let accepted):
            XCTAssertTrue(accepted)
            XCTAssertTrue(StubURLProtocol.isHoldingResponse(path: workspacePath),
                          "The standing approval must finish before the workspace response is released")
        case .deadline:
            XCTFail("The standing approval waited for the held workspace response")
        }
        StubURLProtocol.releaseHeldResponse(path: workspacePath)
        await model.settleApprovalReconciliation()
        XCTAssertEqual(StubURLProtocol.attempts.first, "POST")
        XCTAssertTrue(StubURLProtocol.urls.contains { $0.path == workspacePath })
    }

    /// An overview request that left before the tap comes back still listing
    /// the approval. Applied as it arrived it put the card back, and with it
    /// the Island the owner had just dismissed.
    @MainActor
    func testOverviewReadFromBeforeTheTapCannotResurrectADecidedApproval() async throws {
        let stale = try overviewBody(pending: [pendingApproval()])
        StubURLProtocol.prime([.success(status: 200, body: stale)])
        let model = AppModel(apiClient: makeClient())
        await model.refreshOverview()
        XCTAssertEqual(model.pendingApprovalCount, 1)

        StubURLProtocol.prime([
            .success(status: 200, body: Data(#"{"ok":true,"taskId":"t1","toolCallId":"tc1","approvalId":"a1"}"#.utf8)),
            .success(status: 200, body: stale)
        ])
        let accepted = await model.decideApproval(id: "a1", decision: "approved")
        XCTAssertTrue(accepted)
        XCTAssertEqual(model.pendingApprovalCount, 0, "The card leaves on the tap")
        await model.settleApprovalReconciliation()
        XCTAssertEqual(model.pendingApprovalCount, 0, "A read that predates the decision must not bring it back")
    }

    @MainActor
    func testRejectedDecisionPutsTheApprovalBackWhereItWas() async throws {
        let first = pendingApproval(id: "a1", summary: "First")
        let second = pendingApproval(id: "a2", summary: "Second")
        StubURLProtocol.prime([.success(status: 200, body: try overviewBody(pending: [first, second]))])
        let model = AppModel(apiClient: makeClient())
        await model.refreshOverview()

        StubURLProtocol.prime([.failure(URLError(.timedOut))])
        let accepted = await model.decideApproval(id: "a1", decision: "approved")
        XCTAssertFalse(accepted)
        XCTAssertEqual(model.overview?.approvals.pending.map(\.id), ["a1", "a2"])
        XCTAssertNotNil(model.errorMessage)
    }

    private func suggestionMessage(id: String = "suggestion-message", status: String? = nil) -> ChatMessage {
        ChatMessage(id: id, role: .assistant, parts: [
            .init(type: "text", text: "One more thing from your \"Flights\" watch:"),
            .init(type: "suggestion", suggestionId: "s1", summary: "Fares to Lisbon dropped — want me to hold one?",
                status: status, proposedAction: "Hold the cheapest Lisbon fare"),
        ])
    }

    @MainActor
    func testSuggestionAnswersPostTheContractAndSettleTheCard() async throws {
        for (decision, wire) in [(SuggestionDecision.accepted, "accepted"), (.dismissed, "dismissed"), (.snoozed, "snoozed")] {
            let body = decision == .accepted ? #"{"ok":true,"taskId":"t9"}"# : #"{"ok":true}"#
            StubURLProtocol.prime([
                .success(status: 200, body: Data(body.utf8)),
                .success(status: 401, body: Data())
            ])
            let model = AppModel(apiClient: makeClient(), initialMessages: [suggestionMessage()])
            let failure = await model.decideSuggestion(id: "s1", decision: decision)

            XCTAssertNil(failure)
            let part = try XCTUnwrap(model.messages.first?.suggestionParts.first)
            XCTAssertEqual(part.suggestionStatus.rawValue, wire)
            XCTAssertEqual(part.acceptedTaskId, decision == .accepted ? "t9" : nil)
            XCTAssertEqual(model.messages.first?.visibleTextBubbles.count, 1, "The prose explains the card")

            let url = try XCTUnwrap(StubURLProtocol.urls.first)
            XCTAssertEqual(url.path, "/api/mobile/v1/suggestions/s1")
            let sent = try JSONSerialization.jsonObject(with: try XCTUnwrap(StubURLProtocol.bodies.first))
            XCTAssertEqual(sent as? [String: String], ["decision": wire])
            // Only an accept creates work worth re-reading Activity for; the
            // inbox refresh it triggers failing must stay quiet.
            XCTAssertEqual(StubURLProtocol.attempts, decision == .accepted ? ["POST", "GET"] : ["POST"])
            XCTAssertNil(model.errorMessage)
            XCTAssertEqual(model.pendingApprovalCount, 0)
        }
    }

    @MainActor
    func testRejectedSuggestionAnswerReopensTheCardWithTheReasonInline() async {
        for response in [
            StubURLProtocol.Outcome.success(status: 409, body: Data(#"{"error":"This suggestion was already answered."}"#.utf8)),
            .failure(URLError(.timedOut)),
            .success(status: 200, body: Data(#"{"ok":false}"#.utf8))
        ] {
            StubURLProtocol.prime([response])
            let pending = suggestionMessage()
            let model = AppModel(apiClient: makeClient(), initialMessages: [pending])
            let failure = await model.decideSuggestion(id: "s1", decision: .accepted)

            XCTAssertNotNil(failure)
            XCTAssertEqual(model.messages, [pending], "A failed answer must put the question back exactly")
            XCTAssertNil(model.errorMessage, "The reason belongs on the card, not in a banner")
            XCTAssertEqual(StubURLProtocol.attempts, ["POST"], "An answer is never retried on its own")
        }
        StubURLProtocol.prime([.success(status: 409, body: Data(#"{"error":"This suggestion was already answered."}"#.utf8))])
        let model = AppModel(apiClient: makeClient(), initialMessages: [suggestionMessage()])
        let failure = await model.decideSuggestion(id: "s1", decision: .dismissed)
        XCTAssertEqual(failure, "This suggestion was already answered.")
    }

    /// The answer re-reads its own row, and a read that left before the POST
    /// landed cannot put the question back.
    @MainActor
    func testSuggestionAnswerRereadsItsMessageAndOutlivesAStaleRead() async throws {
        let model = AppModel(apiClient: makeClient())
        let conversation = ConversationView(
            conversation: .init(id: "suggestion-chat", title: "Suggestions", modelOverride: nil,
                archivedAt: nil, isPrimary: true),
            agentName: "Assistant", agentTimezone: "UTC", messages: [suggestionMessage()],
            models: [], goalTitle: nil, canArchive: false, cursor: nil, asyncTurn: nil)
        StubURLProtocol.prime([.success(status: 200, body: try JSONEncoder().encode(conversation))])
        let opened = await model.openConversation(id: "suggestion-chat")
        XCTAssertTrue(opened)

        let stale = ChatUpdates(taskStatus: nil, messages: [], refreshed: [suggestionMessage(status: "pending")],
            superseded: nil, nextCursor: nil, hasMore: false, activity: [])
        StubURLProtocol.prime([
            .success(status: 200, body: Data(#"{"ok":true}"#.utf8)),
            .success(status: 200, body: try JSONEncoder().encode(stale))
        ])
        let failure = await model.decideSuggestion(id: "s1", decision: .dismissed)

        XCTAssertNil(failure)
        XCTAssertEqual(StubURLProtocol.attempts, ["POST", "GET"])
        let reread = try XCTUnwrap(StubURLProtocol.urls.last)
        XCTAssertEqual(reread.path, "/api/mobile/v1/chat/status")
        let refresh = URLComponents(url: reread, resolvingAgainstBaseURL: false)?
            .queryItems?.first { $0.name == "refresh" }?.value
        XCTAssertEqual(refresh, "suggestion-message")
        XCTAssertEqual(model.messages.first?.suggestionParts.first?.suggestionStatus, .dismissed)
    }

    @MainActor
    func testPendingSuggestionIsNeverAPendingApproval() {
        StubURLProtocol.prime([])
        let model = AppModel(apiClient: makeClient(), initialMessages: [
            suggestionMessage(), suggestionMessage(id: "snoozed-message", status: "snoozed")
        ])
        XCTAssertEqual(model.pendingApprovalCount, 0)
        XCTAssertFalse(model.messages.contains(where: \.hasPendingDecision))
        XCTAssertTrue(model.messages.allSatisfy(\.decisionParts.isEmpty))
        XCTAssertTrue(StubURLProtocol.attempts.isEmpty)
    }

    @MainActor
    func testSuggestionAnswerCannotBeSubmittedTwiceWhileSaving() async {
        StubURLProtocol.prime([.stream(body: Data())])
        let model = AppModel(apiClient: makeClient(), initialMessages: [suggestionMessage()])
        let first = Task { await model.decideSuggestion(id: "s1", decision: .dismissed) }
        while StubURLProtocol.attempts.isEmpty { await Task.yield() }
        XCTAssertEqual(model.messages.first?.suggestionParts.first?.suggestionStatus, .pending,
            "A receipt must not claim success before the server confirms it")
        let duplicate = await model.decideSuggestion(id: "s1", decision: .accepted)
        XCTAssertEqual(duplicate, "Your answer is still being saved.")
        XCTAssertEqual(StubURLProtocol.attempts, ["POST"])
        first.cancel()
        let failure = await first.value
        XCTAssertEqual(failure, "Your answer could not be confirmed. Try again.")
        XCTAssertEqual(model.messages.first?.suggestionParts.first?.suggestionStatus, .pending)
    }

    @MainActor
    func testSnoozeSurvivesStaleReadsAfterTheDecisionRefresh() async throws {
        let model = AppModel(apiClient: makeClient())
        let conversation = ConversationView(
            conversation: .init(id: "suggestion-chat", title: "Suggestions", modelOverride: nil,
                archivedAt: nil, isPrimary: true),
            agentName: "Assistant", agentTimezone: "UTC", messages: [suggestionMessage()],
            models: [], goalTitle: nil, canArchive: false, cursor: nil, asyncTurn: nil)
        let conversationBody = try JSONEncoder().encode(conversation)
        StubURLProtocol.prime([.success(status: 200, body: conversationBody)])
        _ = await model.openConversation(id: "suggestion-chat")
        let stale = ChatUpdates(taskStatus: nil, messages: [], refreshed: [suggestionMessage(status: "pending")],
            superseded: nil, nextCursor: nil, hasMore: false, activity: [])
        let until = ISO8601DateFormatter.assistant.string(from: Date().addingTimeInterval(3600))
        let result = SuggestionResult(ok: true, taskId: nil, snoozedUntil: until)
        StubURLProtocol.prime([
            .success(status: 200, body: try JSONEncoder().encode(result)),
            .success(status: 200, body: try JSONEncoder().encode(stale)),
            .success(status: 200, body: conversationBody)
        ])
        let failure = await model.decideSuggestion(id: "s1", decision: .snoozed)
        XCTAssertNil(failure)
        _ = await model.openConversation(id: "suggestion-chat")
        XCTAssertEqual(model.messages.first?.suggestionParts.first?.suggestionStatus, .snoozed)
    }

    func testCancellationIsControlFlowIncludingFoundationWrappers() {
        let cancellations: [Error] = [
            CancellationError(), URLError(.cancelled), APIError.transport(URLError(.cancelled)),
            NSError(domain: NSCocoaErrorDomain, code: NSUserCancelledError),
            NSError(domain: "wrapper", code: 1, userInfo: [NSUnderlyingErrorKey: URLError(.cancelled)])
        ]
        for error in cancellations {
            XCTAssertTrue(isRequestCancellation(error))
        }
        XCTAssertFalse(isRequestCancellation(URLError(.timedOut)))
        XCTAssertFalse(isRequestCancellation(APIError.server(status: 409, message: "Action cancelled by server policy")))
    }

    @MainActor
    func testCancelledRefreshesNeverCreateOrReplaceAnError() async {
        for hasExistingError in [false, true] {
            for read in 0..<4 {
                let iterationID = "\(testCaseID)-\(UUID().uuidString)"
                StubURLProtocol.beginTestCase(iterationID)
                let (client, session) = makeClient(requestScopeID: iterationID)
                let model = AppModel(apiClient: client)
                if hasExistingError {
                    model.reportError(APIError.transport(URLError(.notConnectedToInternet)), retry: {})
                }
                let original = model.errorMessage
                let notice = model.errorNotice
                // A cancelled bootstrap can end the operation before the
                // parallel overview child starts. Every endpoint that did
                // start still makes one attempt and cannot trigger a retry.
                // Each iteration owns its model, URLSession, and request scope,
                // so a late overview start cannot consume the next prime().
                let requests = read == 0 ? 2 : 1
                StubURLProtocol.prime(Array(repeating: .failure(URLError(.cancelled)), count: requests))
                switch read {
                case 0: await model.refreshAll()
                case 1: await model.refreshOverview()
                case 2: await model.refreshWorkspace()
                default: _ = await model.knowledge()
                }
                // A parallel overview may start between two individually
                // locked getters. Compare methods and paths from one snapshot.
                let recorded = StubURLProtocol.requests
                let paths = Set(recorded.map { $0.1.path })
                XCTAssertTrue((1...requests).contains(recorded.count))
                XCTAssertTrue(recorded.allSatisfy { $0.0 == "GET" })
                XCTAssertEqual(paths.count, recorded.count,
                    "Cancellation must not trigger a second attempt for an endpoint")
                if read == 0 {
                    XCTAssertTrue(paths.isSubset(of:
                        ["/api/mobile/v1/bootstrap", "/api/mobile/v1/overview"]))
                }
                XCTAssertEqual(model.errorMessage, original)
                XCTAssertEqual(model.errorNotice, notice)
                XCTAssertEqual(model.errorRetry != nil, hasExistingError)
                StubURLProtocol.endTestCase(iterationID)
                let didDrain = await cancelAndDrain(session)
                XCTAssertTrue(didDrain, "The iteration's URLSession must drain before priming the next case")
            }
        }
    }

    @MainActor
    func testCancelledConnectionDoesNotOpenPairingOrOfferRetry() async {
        // The bootstrap and the overview leave together, so both are cancelled.
        StubURLProtocol.prime([.failure(URLError(.cancelled)), .failure(URLError(.cancelled))])
        let model = AppModel(apiClient: makeClient())
        await model.connect()
        XCTAssertFalse(model.showingConnection)
        XCTAssertFalse(model.isLoading)
        XCTAssertNil(model.errorMessage)
        XCTAssertNil(model.errorNotice)
        XCTAssertNil(model.errorRetry)
    }

    @MainActor
    func testCancelledTaskCannotPublishAnUnrelatedTransportError() async {
        let model = AppModel(apiClient: makeClient())
        let request = Task { @MainActor in
            withUnsafeCurrentTask { $0?.cancel() }
            model.reportError(APIError.transport(URLError(.networkConnectionLost)), retry: {})
        }
        await request.value
        XCTAssertNil(model.errorMessage)
        XCTAssertNil(model.errorRetry)
    }

    @MainActor
    func testAutomaticRefreshFailuresAreQuietButExplicitRefreshRemainsActionable() async {
        let model = AppModel(apiClient: makeClient())
        for read in 0..<3 {
            StubURLProtocol.prime([.failure(URLError(.notConnectedToInternet))])
            switch read {
            case 0: await model.refreshAll(reportFailure: false)
            case 1: await model.refreshOverview(reportFailure: false)
            default: await model.refreshWorkspace(reportFailure: false)
            }
            XCTAssertNil(model.errorNotice)
            XCTAssertNil(model.errorRetry)
        }
        StubURLProtocol.prime([.failure(URLError(.notConnectedToInternet))])
        await model.refreshOverview()
        XCTAssertEqual(model.errorNotice?.title, "You’re offline")
        XCTAssertNotNil(model.errorRetry)
        model.dismissError()
        XCTAssertNil(model.errorMessage)
        XCTAssertNil(model.errorNotice)
        XCTAssertNil(model.errorRetry)
    }

    @MainActor
    func testRecoveredReadClearsOnlyItsOwnNotice() async throws {
        let model = AppModel(apiClient: makeClient())
        let overview = OverviewResponse(generatedAt: "2026-09-07",
            activity: ActivityList(items: [], archivedCount: 0),
            goals: GoalsDashboard(items: [], archivedCount: 0),
            approvals: ApprovalInbox(pending: [], resolved: []),
            documents: DocumentsOverview(documents: [], stats: DocumentStats(total: 0, ready: 0, pending: 0, chunks: 0),
                primaryConversationId: "test"))
        let body = try JSONEncoder().encode(overview)
        StubURLProtocol.prime([.failure(URLError(.notConnectedToInternet))])
        await model.refreshOverview()
        XCTAssertNotNil(model.errorNotice)
        StubURLProtocol.prime([.success(status: 200, body: body)])
        await model.refreshOverview(reportFailure: false)
        XCTAssertNil(model.errorNotice)
        model.reportError(APIError.server(status: 400, message: "Your edit could not be saved."))
        StubURLProtocol.prime([.success(status: 200, body: body)])
        await model.refreshOverview(reportFailure: false)
        XCTAssertEqual(model.errorMessage, "Your edit could not be saved.")
    }

    @MainActor
    func testActualFailuresKeepUsefulCopyAndNeverInheritAnUnsafeRetry() {
        let model = AppModel(apiClient: makeClient())
        model.reportError(APIError.transport(URLError(.timedOut)), retry: {})
        XCTAssertNotNil(model.errorRetry)
        XCTAssertEqual(model.errorNotice?.title, "Connection interrupted")
        model.reportError(APIError.server(status: 400, message: "Choose a valid date."), retry: {})
        XCTAssertNil(model.errorRetry)
        XCTAssertEqual(model.errorNotice?.message, "Choose a valid date.")
        model.reportError(APIError.decoding(model: "InternalModel", detail: "raw implementation detail"))
        XCTAssertFalse(model.errorNotice?.message.contains("InternalModel") ?? true)
        XCTAssertTrue(model.errorNotice?.message.contains("app update") ?? false)
        model.errorMessage = "Your draft is preserved."
        XCTAssertEqual(model.errorNotice?.message, "Your draft is preserved.")
    }

    @MainActor
    func testErrorBannerVisualStates() async throws {
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        for (name, scheme, width, size, retryable) in [
            ("light", ColorScheme.light, CGFloat(393), DynamicTypeSize.large, true),
            ("dark", ColorScheme.dark, CGFloat(393), DynamicTypeSize.large, true),
            ("compact", ColorScheme.light, CGFloat(320), DynamicTypeSize.large, true),
            ("accessible", ColorScheme.light, CGFloat(393), DynamicTypeSize.accessibility3, true),
            ("validation", ColorScheme.light, CGFloat(393), DynamicTypeSize.large, false)
        ] {
            let window = UIWindow(windowScene: scene)
            window.frame = CGRect(x: 0, y: 0, width: width, height: 600)
            window.overrideUserInterfaceStyle = scheme == .light ? .light : .dark
            let content = VStack {
                AssistantErrorBanner(
                    notice: retryable
                        ? AssistantErrorNotice(error: APIError.transport(URLError(.notConnectedToInternet)))
                        : AssistantErrorNotice(message: "Choose a valid date before saving this occasion."),
                    retry: retryable ? {} : nil,
                    dismiss: {}
                )
                .padding(12)
                Spacer()
            }
            .background(AssistantTheme.canvas(for: scheme))
            .environment(\.colorScheme, scheme)
            .environment(\.dynamicTypeSize, size)
            window.rootViewController = UIHostingController(rootView: content)
            window.isHidden = false
            defer { window.isHidden = true; window.rootViewController = nil }
            try await Task.sleep(for: .milliseconds(250))
            window.layoutIfNeeded()
            let image = UIGraphicsImageRenderer(bounds: window.bounds).image { _ in
                window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
            }
            let attachment = XCTAttachment(image: image)
            attachment.name = "error-banner-\(name)"
            attachment.lifetime = .keepAlways
            add(attachment)
        }
    }

    @MainActor
    func testHeldSystemSurfaceEnsureDelaysChatPOSTUntilReleased() async throws {
        let surfaces = HeldEnsureAppSystemSurfaces()
        let model = AppModel(apiClient: makeClient(), systemSurfaces: surfaces)
        StubURLProtocol.primeBootstrap(try notificationBootstrap())
        await model.refreshAll()
        XCTAssertNotNil(model.composerDraftScope)

        StubURLProtocol.prime([], tokens: ["Bearer t": [
            .stream(body: Data()),
            .operationCancellation(status: 200, outcome: "cancelled_before_admission"),
        ]])
        model.send("Check the locally held system surface before sending")
        XCTAssertEqual(model.sendDisplayState?.phase, .sending)
        let ensureDeadline = ContinuousClock.now.advanced(by: .seconds(2))
        while !surfaces.ensureEntered && ContinuousClock.now < ensureDeadline {
            try await Task.sleep(for: .milliseconds(10))
        }
        XCTAssertTrue(surfaces.ensureEntered, "The send task should enter the injected surface dependency")
        XCTAssertFalse(StubURLProtocol.requests.contains {
            $0.0 == "POST" && $0.1.path == "/api/mobile/v1/chat"
        }, "The current implementation awaits systemSurfaces.ensure before dispatching the chat POST")

        surfaces.releaseEnsure()
        let postDeadline = ContinuousClock.now.advanced(by: .seconds(2))
        while !StubURLProtocol.requests.contains(where: {
            $0.0 == "POST" && $0.1.path == "/api/mobile/v1/chat"
        }), ContinuousClock.now < postDeadline {
            try await Task.sleep(for: .milliseconds(10))
        }
        let acceptedDeadline = ContinuousClock.now.advanced(by: .seconds(2))
        while model.sendDisplayState?.phase != .working && ContinuousClock.now < acceptedDeadline {
            await Task.yield()
        }
        let chatRequest = try XCTUnwrap(StubURLProtocol.requests.first {
            $0.0 == "POST" && $0.1.path == "/api/mobile/v1/chat"
        })
        let payload = try XCTUnwrap(JSONSerialization.jsonObject(with: chatRequest.3) as? [String: Any])
        let operationID = try XCTUnwrap(payload["clientOperationId"] as? String)
        let authorization = try XCTUnwrap(chatRequest.2.first {
            $0.key.caseInsensitiveCompare("authorization") == .orderedSame
        }?.value)
        XCTAssertEqual(model.sendDisplayState?.phase, .working,
            "The validated HTTP response advances the same turn from local Sending to Working")

        model.cancelSend()
        let cancellationDeadline = ContinuousClock.now.advanced(by: .seconds(2))
        while model.isSending && ContinuousClock.now < cancellationDeadline {
            try await Task.sleep(for: .milliseconds(10))
        }
        StubURLProtocol.cancelStream(operationId: operationID, authorization: authorization)
        XCTAssertFalse(model.isSending, "The fixture settles through the existing operation-cancellation receipt")
    }

    @MainActor
    func testChatFollowsNewMessagesAndGrowingStreamWhileAtBottom() async throws {
        let model = AppModel(
            apiClient: makeClient(),
            systemSurfaces: RecordingAppSystemSurfaces()
        )
        // A chat read alone is not an authenticated composer session.
        StubURLProtocol.primeBootstrap(try notificationBootstrap())
        await model.refreshAll()
        XCTAssertNotNil(model.composerDraftScope)
        var messages = (0..<16).map { index in
            ChatMessage(id: "follow-\(index)", role: .assistant,
                parts: [.init(type: "text", text: "Earlier message \(index).\nKeep the latest response above the input.")])
        }
        func loadMessages() async throws {
            let conversation = ConversationView(
                conversation: .init(id: "follow-chat", title: "Follow test", modelOverride: nil,
                    archivedAt: nil, isPrimary: true),
                agentName: "Assistant", agentTimezone: "UTC", messages: messages,
                models: [], goalTitle: nil, canArchive: false, cursor: nil, asyncTurn: nil)
            StubURLProtocol.prime([.success(status: 200, body: try JSONEncoder().encode(conversation))])
            let opened = await model.openConversation(id: "follow-chat")
            XCTAssertTrue(opened)
        }
        try await loadMessages()
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        let previousKeyWindow = scene.keyWindow
        let window = UIWindow(windowScene: scene)
        window.frame = CGRect(x: 0, y: 0, width: 393, height: 852)
        window.rootViewController = UIHostingController(rootView:
            ChatView(safeAreaTopInset: 62, safeAreaBottomInset: 34,
                safeAreaLeadingInset: 0, safeAreaTrailingInset: 0)
                .environment(model))
        window.makeKeyAndVisible()
        defer {
            model.cancelSend()
            window.isHidden = true
            window.rootViewController = nil
            previousKeyWindow?.makeKey()
        }
        func descendants(_ view: UIView) -> [UIView] { [view] + view.subviews.flatMap(descendants) }
        func transcriptScrollView() -> UIScrollView? {
            descendants(window).compactMap { $0 as? UIScrollView }.first { !($0 is UITextView) }
        }
        // Hosting is asynchronous; wait for the view this test actually inspects.
        let mountDeadline = ContinuousClock.now.advanced(by: .seconds(3))
        var mountedScroll = transcriptScrollView()
        while mountedScroll == nil, ContinuousClock.now < mountDeadline {
            try await Task.sleep(for: .milliseconds(50))
            mountedScroll = transcriptScrollView()
        }
        let scroll = try XCTUnwrap(mountedScroll)
        func assertAtBottom(file: StaticString = #filePath, line: UInt = #line) async throws {
            let deadline = ContinuousClock.now.advanced(by: .seconds(3))
            var settled = 0
            repeat {
                try await Task.sleep(for: .milliseconds(100))
                window.layoutIfNeeded()
                let error = abs(scroll.contentOffset.y + scroll.bounds.height
                    - scroll.contentSize.height - scroll.adjustedContentInset.bottom)
                settled = error <= 2 ? settled + 1 : 0
            } while settled < 3 && ContinuousClock.now < deadline
            XCTAssertEqual(scroll.contentOffset.y + scroll.bounds.height,
                scroll.contentSize.height + scroll.adjustedContentInset.bottom, accuracy: 2,
                "Incoming content must keep the newest edge visible", file: file, line: line)
        }
        try await assertAtBottom()
        messages.append(ChatMessage(id: "incoming", role: .assistant,
            parts: [.init(type: "text", text: String(repeating: "A newly arrived response.\n", count: 40))]))
        try await loadMessages()
        try await assertAtBottom()

        func chunk(_ text: String) throws -> Data {
            let json = try JSONSerialization.data(withJSONObject: ["type": "text-delta", "delta": text])
            return Data("data: \(String(decoding: json, as: UTF8.self))\n\n".utf8)
        }
        StubURLProtocol.prime([.stream(body: try chunk("First words.\n"))])
        model.send("Continue with a detailed response.")
        XCTAssertEqual(model.sendDisplayState?.phase, .sending,
            "The provisional assistant row gives immediate honest local feedback")
        let provisionalStreamID = model.messages.last?.id

        // Keep request dispatch, stream readiness, and consumed text inside
        // the original three-second first-delta budget. The stub sends the
        // initial body synchronously before marking this stream ready.
        let firstDeltaDeadline = ContinuousClock.now.advanced(by: .seconds(3))
        var readyStream: (operationID: String, authorization: String)?
        while (readyStream == nil || model.messages.last?.text != "First words.\n"),
              ContinuousClock.now < firstDeltaDeadline {
            for (method, url, headers, body) in StubURLProtocol.requests
            where method == "POST" && url.path == "/api/mobile/v1/chat" {
                let payload = try? JSONSerialization.jsonObject(with: body) as? [String: Any]
                let operationID = payload?["clientOperationId"] as? String
                let authorization = headers.first {
                    $0.key.caseInsensitiveCompare("authorization") == .orderedSame
                }?.value
                if let operationID, let authorization,
                   StubURLProtocol.isStreamReady(operationId: operationID, authorization: authorization) {
                    readyStream = (operationID, authorization)
                    break
                }
            }
            if readyStream == nil || model.messages.last?.text != "First words.\n" {
                try await Task.sleep(for: .milliseconds(50))
            }
        }
        XCTAssertNotNil(readyStream, "The chat POST and initial stream delivery must become ready within the first-delta budget")
        let stream = try XCTUnwrap(readyStream)
        let chatRequests = StubURLProtocol.requests.filter {
            $0.0 == "POST" && $0.1.path == "/api/mobile/v1/chat"
        }
        XCTAssertEqual(chatRequests.count, 1, "The initial text delta belongs to one chat POST")
        let chatBody = try XCTUnwrap(chatRequests.first?.3)
        let chatPayload = try XCTUnwrap(JSONSerialization.jsonObject(with: chatBody) as? [String: Any])
        XCTAssertEqual(chatPayload["conversationId"] as? String, "follow-chat")
        XCTAssertEqual(chatPayload["clientOperationId"] as? String, stream.operationID)
        let sentMessages = try XCTUnwrap(chatPayload["messages"] as? [[String: Any]])
        let sentParts = try XCTUnwrap(sentMessages.first?["parts"] as? [[String: Any]])
        XCTAssertEqual(sentParts.first?["text"] as? String, "Continue with a detailed response.")
        XCTAssertEqual(
            chatRequests.first?.2.first { $0.key.caseInsensitiveCompare("authorization") == .orderedSame }?.value,
            stream.authorization
        )
        XCTAssertEqual(model.messages.last?.text, "First words.\n")
        let streamID = model.messages.last?.id
        XCTAssertEqual(streamID, provisionalStreamID,
            "The first actual delta updates the exact provisional assistant row already shown")
        XCTAssertNil(model.sendDisplayState,
            "The first readable delta replaces the phase label in the same provisional row")
        try await assertAtBottom()
        for index in 1...3 {
            let delta = String(repeating: "Streaming section \(index).\n", count: 35)
            let previousText = model.messages.last?.text ?? ""
            StubURLProtocol.appendStream(
                try chunk(delta), operationId: stream.operationID, authorization: stream.authorization
            )
            // Use the same bounded state wait as the first streamed chunk above.
            let deltaDeadline = ContinuousClock.now.advanced(by: .seconds(3))
            while model.messages.last?.text != previousText + delta, ContinuousClock.now < deltaDeadline {
                try await Task.sleep(for: .milliseconds(50))
            }
            XCTAssertEqual(model.messages.last?.text, previousText + delta)
            XCTAssertEqual(model.messages.last?.id, streamID)
            XCTAssertTrue(model.isSending)
            try await assertAtBottom()
        }
    }

    func testCardFormUnknownResponseReplaysTheExactFrozenBody() async throws {
        let submission = CardFormSubmission(
            protocolVersion: CardFormSubmission.currentProtocol,
            conversationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
            cardId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
            expectedRevisionId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
            formId: "trip_plan",
            operationId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
            values: ["destination": .string("Portland"), "confirmed": .boolean(false)],
            ownerMessageText: "Plan a weekend in Portland."
        )
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        let exactBody = try encoder.encode(submission)
        let pending = CardFormPendingRequest(submission: submission, body: exactBody)
        StubURLProtocol.prime([
            .failure(URLError(.networkConnectionLost)),
            .success(status: 202, body: Data(#"{"ok":true,"created":true,"taskId":"eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee","messageId":"ffffffff-ffff-4fff-8fff-ffffffffffff","taskStatus":"pending","messageCursor":"cursor-1","queueGeneration":1,"dispatch":"outbox"}"#.utf8))
        ])

        let client = makeClient()
        let unknown = try await client.submitCardForm(pending)
        let accepted = try await client.submitCardForm(pending)

        XCTAssertEqual(unknown.admission.operationId, submission.operationId)
        if case .outcomeUnknown = unknown.admission.outcome {} else { XCTFail("A missing reply must remain unknown") }
        if case .accepted(let receipt) = accepted.admission.outcome {
            XCTAssertEqual(receipt.taskId, "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee")
            XCTAssertEqual(accepted.messageCursor, "cursor-1")
        } else {
            XCTFail("The replayed request should return the durable admission receipt")
        }
        XCTAssertEqual(StubURLProtocol.urls.map(\.path), [
            "/api/mobile/v1/chat/forms", "/api/mobile/v1/chat/forms"
        ])
        XCTAssertEqual(StubURLProtocol.bodies, [exactBody, exactBody])
    }

    func testCardFormServerErrorStaysUnknownAndRetriesOnlyTheFrozenSubmission() async throws {
        let submission = CardFormSubmission(
            protocolVersion: CardFormSubmission.currentProtocol,
            conversationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
            cardId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
            expectedRevisionId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
            formId: "trip_plan",
            operationId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
            values: ["confirmed": .boolean(false)],
            ownerMessageText: "Please plan this trip."
        )
        var encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        let body = try encoder.encode(submission)
        let pending = CardFormPendingRequest(submission: submission, body: body)
        StubURLProtocol.prime([
            .success(status: 503, body: Data(#"{"error":"temporarily unavailable"}"#.utf8)),
            .success(status: 202, body: Data(#"{"ok":true,"created":false,"taskId":"eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee","messageId":"ffffffff-ffff-4fff-8fff-ffffffffffff","taskStatus":"pending","messageCursor":"cursor-replay","queueGeneration":1,"dispatch":"outbox"}"#.utf8)),
        ])

        let client = makeClient()
        let first = try await client.submitCardForm(pending)
        let replay = try await client.submitCardForm(pending)

        if case .outcomeUnknown = first.admission.outcome {} else {
            XCTFail("A server error does not prove whether the admission committed")
        }
        if case .accepted = replay.admission.outcome {} else {
            XCTFail("The exact replay should recover the durable admission receipt")
        }
        XCTAssertEqual(replay.messageCursor, "cursor-replay")
        XCTAssertEqual(StubURLProtocol.attempts, ["POST", "POST"])
        XCTAssertEqual(StubURLProtocol.bodies, [body, body])
    }

    func testCardFormMalformedSuccessWithoutCursorRemainsUnknown() async throws {
        let submission = CardFormSubmission(
            protocolVersion: CardFormSubmission.currentProtocol,
            conversationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
            cardId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
            expectedRevisionId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
            formId: "trip_plan",
            operationId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
            values: ["confirmed": .boolean(false)],
            ownerMessageText: "Please plan this trip."
        )
        var encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        let body = try encoder.encode(submission)
        let pending = CardFormPendingRequest(submission: submission, body: body)
        StubURLProtocol.prime([.success(status: 202, body: Data(#"{"ok":true,"created":true,"taskId":"eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee","messageId":"ffffffff-ffff-4fff-8fff-ffffffffffff","taskStatus":"pending","queueGeneration":1}"#.utf8))])

        let result = try await makeClient().submitCardForm(pending)

        if case .outcomeUnknown = result.admission.outcome {} else {
            XCTFail("A 2xx response without the required cursor cannot confirm a committed admission")
        }
        XCTAssertNil(result.messageCursor)
        XCTAssertEqual(StubURLProtocol.bodies, [body])
    }

    func testCardFormGenericConflictAndExpiredAuthorizationRemainUnknownButActivePointerIsTyped() async throws {
        let submission = CardFormSubmission(
            protocolVersion: CardFormSubmission.currentProtocol,
            conversationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
            cardId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
            expectedRevisionId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
            formId: "trip_plan",
            operationId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
            values: ["confirmed": .boolean(false)],
            ownerMessageText: "Please plan this trip."
        )
        let body = try JSONEncoder().encode(submission)
        let pending = CardFormPendingRequest(submission: submission, body: body)
        StubURLProtocol.prime([
            .success(status: 409, body: Data(#"{"ok":false,"error":"A conflict occurred."}"#.utf8)),
            .success(status: 401, body: Data(#"{"error":"expired"}"#.utf8)),
            .success(status: 409, body: Data(#"{"ok":false,"reason":"active_form","activeTaskId":"eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee","taskStatus":"waiting_approval","error":"Another form is active."}"#.utf8)),
            .success(status: 409, body: Data(#"{"ok":false,"reason":"active_form","activeTaskId":"eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee","taskStatus":"future_state","error":"Another form is active."}"#.utf8)),
        ])

        let client = makeClient()
        let conflict = try await client.submitCardForm(pending)
        let expired = try await client.submitCardForm(pending)
        let active = try await client.submitCardForm(pending)
        let unknownStatus = try await client.submitCardForm(pending)

        if case .outcomeUnknown = conflict.admission.outcome {} else { XCTFail("A generic conflict cannot prove the request was not committed") }
        if case .outcomeUnknown = expired.admission.outcome {} else { XCTFail("An expired authorization response may follow a committed request") }
        if case let .activeForm(pointer) = active.admission.outcome {
            XCTAssertEqual(pointer.taskId, "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee")
            XCTAssertEqual(pointer.taskStatus, "waiting_approval")
        } else { XCTFail("Only a validated active_form response exposes an owner task pointer") }
        if case .outcomeUnknown = unknownStatus.admission.outcome {} else {
            XCTFail("An unknown task status must not be surfaced as a trusted active-task pointer")
        }
        XCTAssertEqual(StubURLProtocol.bodies, [body, body, body, body])
    }

    func testCardFormRejectsOversizedFrozenBodyBeforeNetworkAccess() async throws {
        StubURLProtocol.prime([])
        let submission = CardFormSubmission(
            protocolVersion: CardFormSubmission.currentProtocol,
            conversationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
            cardId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
            expectedRevisionId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
            formId: "trip_plan",
            operationId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
            values: ["confirmed": .boolean(false)],
            ownerMessageText: "Please plan this trip."
        )
        let oversized = CardFormPendingRequest(submission: submission, body: Data(repeating: 0x41, count: 16 * 1024 + 1))
        do {
            _ = try await makeClient().submitCardForm(oversized)
            XCTFail("The form route has a 16 KiB body limit")
        } catch APIError.invalidResponse {}
        XCTAssertTrue(StubURLProtocol.urls.isEmpty)
    }

    func testCardFormStaleRevisionIsADefiniteRejection() async throws {
        let submission = CardFormSubmission(
            protocolVersion: CardFormSubmission.currentProtocol,
            conversationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
            cardId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
            expectedRevisionId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
            formId: "trip_plan",
            operationId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
            values: ["confirmed": .boolean(false)],
            ownerMessageText: "Please plan this trip."
        )
        let body = try JSONEncoder().encode(submission)
        let pending = CardFormPendingRequest(submission: submission, body: body)
        StubURLProtocol.prime([.success(status: 409, body: Data(#"{"ok":false,"reason":"stale_revision","error":"The card changed."}"#.utf8))])

        let result = try await makeClient().submitCardForm(pending)

        if case let .rejected(status, reason) = result.admission.outcome {
            XCTAssertEqual(status, 409)
            XCTAssertEqual(reason, "stale_revision")
        } else {
            XCTFail("An explicit stale-revision conflict is definite and must not remain unknown")
        }
        XCTAssertNil(result.messageCursor)
        XCTAssertEqual(StubURLProtocol.bodies, [body])
    }

    func testNativeFormProjectionIsNegotiatedOnlyAfterSecureSessionReadiness() async throws {
        StubURLProtocol.prime([
            .success(status: 200, body: Data(#"{"findings":[]}"#.utf8)),
            .success(status: 200, body: Data(#"{"findings":[]}"#.utf8)),
        ])
        let client = makeClient()
        let valueCopy = client

        _ = try await client.knowledgeCleanup()
        valueCopy.enableNativeCardForms()
        _ = try await client.knowledgeCleanup()

        let formHeaders = StubURLProtocol.headers.map { headers in
            headers.first { $0.key.caseInsensitiveCompare("x-assistant-card-forms") == .orderedSame }?.value
        }
        XCTAssertEqual(formHeaders, [nil, "card-form-v1"])

        let replacement = client.replacingConfiguration(
            APIConfiguration(baseURL: URL(string: "https://other-assistant.test")!, token: "new-token")
        )
        XCTAssertFalse(replacement.nativeCardFormsEnabled,
                       "A new server must bootstrap without advertising the previous encrypted session")
    }

    func testConfirmedPersonOccasionsReadsSelectedPersonOnReopen() async throws {
        let siblingID = "7a20b04c-c40f-4f4e-98fc-0130dedc4301"
        let cousinID = "7a20b04c-c40f-4f4e-98fc-0130dedc4302"
        func body(_ id: String, occasions: String) -> Data {
            Data("""
            {"personId":"\(id)","name":"Alex Rivera","relationship":"Sibling","occasions":\(occasions)}
            """.utf8)
        }
        let birthday = #"[{"id":"birthday","kind":"birthday","label":"Birthday","month":2,"day":29,"year":null}]"#
        StubURLProtocol.prime([
            .success(status: 200, body: body(siblingID, occasions: birthday)),
            .success(status: 200, body: body(siblingID, occasions: "[]")),
            .success(status: 200, body: body(cousinID, occasions: birthday)),
        ])
        let client = makeClient()
        let first = try await client.confirmedPersonOccasions(id: siblingID)
        XCTAssertEqual(first.occasions.first?.day, 29)
        XCTAssertNil(first.occasions.first?.year)
        let reopened = try await client.confirmedPersonOccasions(id: siblingID)
        XCTAssertTrue(reopened.occasions.isEmpty)
        do {
            _ = try await client.confirmedPersonOccasions(id: siblingID)
            XCTFail("The client accepted occasions for a different person")
        } catch APIError.invalidResponse {}
        XCTAssertEqual(StubURLProtocol.attempts, ["GET", "GET", "GET"])
        for url in StubURLProtocol.urls {
            XCTAssertEqual(url.path, "/api/mobile/v1/memory/people/\(siblingID)")
            XCTAssertEqual(url.query, "view=occasions")
        }
    }

    private func makeClient(clientID: String? = nil, token: String = "t") -> APIClient {
        makeClient(clientID: clientID, token: token, requestScopeID: testCaseID).client
    }

    private func ownerMemoryCorrectionHandle(memoryID: String, operationID: String, hash: String, revision: String, content: String) -> String {
        let claims: [String: Any] = [
            "version": 1,
            "purpose": "mobile_owner_memory_correction",
            "principal": ["kind": "configured_installation_bearer"],
            "scope": [
                "ownerId": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
                "sessionDigest": String(repeating: "c", count: 64),
                "epoch": "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
                "privacyGeneration": NSNull(),
                "command": "correct_owner_memory",
                "operationId": operationID,
                "targetId": memoryID,
                "nonce": "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
                "issuedAt": 1_000,
                "expiresAt": 601_000,
            ],
            "expectedContentHash": hash,
            "expectedMemoryRevision": revision,
            "requestHash": ownerMemoryCorrectionRequestHash(memoryID: memoryID, operationID: operationID, hash: hash, revision: revision, content: content),
        ]
        let payload = try! JSONSerialization.data(withJSONObject: claims, options: [.sortedKeys])
            .base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
        return "omc1.\(payload).\(String(repeating: "A", count: 43))"
    }

    private func ownerMemoryCorrectionRequestHash(memoryID: String, operationID: String, hash: String, revision: String, content: String) -> String {
        OwnerMemoryCorrectionApplyRequest(
            memoryId: memoryID, operationId: operationID,
            expectedContentHash: hash, expectedMemoryRevision: revision, content: content
        ).canonicalRequestHash
    }

    private func makeOwnerMemoryCorrectionAuthorization(
        memoryID: String,
        operationID: String,
        hash: String,
        revision: String,
        content: String
    ) -> OwnerMemoryCorrectionAuthorization {
        let response = OwnerMemoryCorrectionAuthorizationResponse(
            version: 1, intent: "authorized", command: "correct_owner_memory",
            memoryId: memoryID, operationId: operationID,
            authorization: ownerMemoryCorrectionHandle(memoryID: memoryID, operationID: operationID, hash: hash, revision: revision, content: content),
            expiresAt: "expired-is-still-status-readable"
        )
        return OwnerMemoryCorrectionAuthorization(
            response: response, expectedContentHash: hash,
            expectedMemoryRevision: revision, content: content
        )
    }

    private func makeClient(clientID: String? = nil, token: String = "t",
                            requestScopeID: String,
                            securityReviewDeadline: TimeInterval = 12,
                            delegate: URLSessionDelegate? = nil) -> (client: APIClient, session: URLSession) {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [StubURLProtocol.self]
        configuration.httpAdditionalHeaders = ["X-Assistant-Test-Case": requestScopeID]
        let session = URLSession(configuration: configuration, delegate: delegate, delegateQueue: nil)
        sessionLock.withLock { testSessions.append(session) }
        let client = APIClient(
            configuration: .init(baseURL: URL(string: "https://assistant.test")!, token: token),
            session: session,
            clientID: clientID,
            securityReviewDeadline: securityReviewDeadline
        )
        return (client, session)
    }

    /// End one repeated fixture scope before the next one is primed. A late
    /// URLProtocol start carries the old scope ID and cannot consume the next
    /// iteration's global response queue.
    private func cancelAndDrain(_ session: URLSession, invalidate: Bool = true) async -> Bool {
        if invalidate { session.invalidateAndCancel() }
        let deadline = ContinuousClock.now + .seconds(2)
        while ContinuousClock.now < deadline {
            let tasks = await withCheckedContinuation { continuation in
                session.getAllTasks { continuation.resume(returning: $0) }
            }
            if tasks.isEmpty { return true }
            tasks.forEach { $0.cancel() }
            try? await Task.sleep(for: .milliseconds(10))
        }
        return false
    }

    /// The failure this whole change exists for: the first attempt is handed a
    /// connection that died during suspension, and the second one succeeds.
    func testReadRetriesOnceAfterATimeout() async throws {
        let body = Data(#"{"findings":[]}"#.utf8)
        StubURLProtocol.prime([
            .failure(URLError(.timedOut)),
            .success(status: 200, body: body),
        ])

        let cleanup = try await makeClient().knowledgeCleanup()

        XCTAssertEqual(cleanup.findings.count, 0)
        XCTAssertEqual(StubURLProtocol.attempts, ["GET", "GET"])
    }

    /// A retry that fails too reports the transport error, not Foundation's.
    func testRepeatedTimeoutSurfacesTransportCopy() async {
        StubURLProtocol.prime([
            .failure(URLError(.timedOut)),
            .failure(URLError(.timedOut)),
        ])

        do {
            _ = try await makeClient().knowledgeCleanup()
            XCTFail("expected the second timeout to propagate")
        } catch let error as APIError {
            XCTAssertTrue(error.isTransport)
            XCTAssertEqual(
                error.errorDescription,
                "Couldn't reach your assistant — it may still be waking up."
            )
        } catch {
            XCTFail("expected APIError.transport, got \(error)")
        }
        XCTAssertEqual(StubURLProtocol.attempts, ["GET", "GET"])
    }

    /// Writes are never replayed: the server may well have applied the first
    /// one before its answer went missing, and a doubled decision is worse
    /// than a visible failure.
    func testWriteIsNotRetried() async {
        StubURLProtocol.prime([.failure(URLError(.timedOut))])

        do {
            _ = try await makeClient().decideApproval(id: "a1", decision: "approved")
            XCTFail("expected the timeout to propagate")
        } catch let error as APIError {
            XCTAssertTrue(error.isTransport)
        } catch {
            XCTFail("expected APIError.transport, got \(error)")
        }
        XCTAssertEqual(StubURLProtocol.attempts, ["POST"])
    }

    /// Only failures a fresh connection could plausibly fix are retried.
    func testUnrecoverableTransportFailureIsNotRetried() async {
        let testToken = "nonretryable-transport-test"
        StubURLProtocol.prime([], tokens: [
            "Bearer \(testToken)": [
                .failure(URLError(.unsupportedURL)),
                .failure(URLError(.unsupportedURL)),
            ],
        ])

        do {
            _ = try await makeClient(token: testToken).knowledgeCleanup()
            XCTFail("expected the error to propagate")
        } catch let error as APIError {
            XCTAssertTrue(error.isTransport)
        } catch {
            XCTFail("expected APIError.transport, got \(error)")
        }
        let cleanupAttempts = StubURLProtocol.requests.filter {
            $0.1.path == "/api/mobile/v1/knowledge/cleanup"
                && $0.2.first(where: { $0.key.caseInsensitiveCompare("authorization") == .orderedSame })?.value == "Bearer \(testToken)"
        }.map { $0.0 }
        XCTAssertEqual(cleanupAttempts, ["GET"], "A non-retryable failure must not retry the knowledge-cleanup read")
    }

    /// A server that answered is not a transport failure, so the banner must
    /// not offer to retry it — the same answer would come back.
    func testServerErrorIsNotTreatedAsTransport() async {
        StubURLProtocol.prime([
            .success(status: 500, body: Data(#"{"error":"boom"}"#.utf8)),
        ])

        do {
            _ = try await makeClient().knowledgeCleanup()
            XCTFail("expected a server error")
        } catch let error as APIError {
            XCTAssertFalse(error.isTransport)
            XCTAssertEqual(error.errorDescription, "boom")
        } catch {
            XCTFail("expected APIError.server, got \(error)")
        }
        XCTAssertEqual(StubURLProtocol.attempts, ["GET"])
    }

    func testOfflineGetsItsOwnCopy() {
        let error = APIError.transport(URLError(.notConnectedToInternet))
        XCTAssertEqual(error.errorDescription, "You appear to be offline.")
    }
}

extension APIClientRetryTests {
    func testEstimatedCostOverviewUsesScopedGetAndPreservesUnavailableInventory() async throws {
        let body = #"{"ok":true,"requests":null,"tracking":{"observedAt":"2029-01-01T00:00:00Z","complete":false,"recordedDailyMicros":null,"recordedMonthlyMicros":null,"totalHeldMicros":null,"historicalUnknownMicros":null,"pendingApprovalMicros":null,"dailyPlannedExposureMicros":null,"monthlyPlannedExposureMicros":null}}"#
        StubURLProtocol.prime([.success(status: 200, body: Data(body.utf8))])
        let overview = try await makeClient().estimatedCostOverview()
        XCTAssertNil(overview.requests)
        XCTAssertNil(overview.tracking?.pendingApprovalMicros)
        XCTAssertEqual(StubURLProtocol.attempts, ["GET"])
        XCTAssertEqual(StubURLProtocol.urls.first?.path, "/api/mobile/v1/chat/estimated-cost/overview")
    }

    func testEstimatedCostDecisionDoesNotRetryAndAcceptsBoundStaleReceipt() async throws {
        let decision = EstimatedCostDecision(operationId: "op-1", quoteId: "q-1", quoteVersion: "v1", decisionId: "d-1", decision: "approve")
        StubURLProtocol.prime([.failure(URLError(.timedOut)),
                               .success(status: 200, body: Data(#"{"ok":true}"#.utf8))])
        do {
            _ = try await makeClient().decideEstimatedCost(decision)
            XCTFail("A lost decision response must not replay the POST")
        } catch { XCTAssertEqual(StubURLProtocol.attempts, ["POST"]) }
        StubURLProtocol.prime([.success(status: 409, body: Data(#"{"ok":true,"receipt":{"operationId":"op-1","quoteId":"q-1","decisionId":"d-1","status":"stale"}}"#.utf8))])
        let receipt = try await makeClient().decideEstimatedCost(decision)
        XCTAssertEqual(receipt.status, "stale")
        XCTAssertEqual(StubURLProtocol.attempts, ["POST"])
        XCTAssertEqual(StubURLProtocol.urls.first?.path, "/api/mobile/v1/chat/estimated-cost/decision")
    }
    func testPhoneCalendarSharingUsesVerifiedOwnerAndGenerationWireContract() async throws {
        let activeState = #"{"version":1,"ownerId":"owner-1","publisherId":"publisher-1","generation":1,"enabled":true,"consentVersion":1,"calendars":[{"id":"work","name":"Work","purpose":"commitments"}],"updatedAt":"2026-10-22T12:00:00Z","mutationId":"mutation-1"}"#
        let disabledState = #"{"version":1,"ownerId":"owner-1","publisherId":"publisher-1","generation":2,"enabled":false,"consentVersion":1,"calendars":[],"updatedAt":"2026-10-22T12:01:00Z"}"#
        let stateBody = #"{"ok":true,"state":\#(activeState)}"#
        let disabledBody = #"{"ok":true,"state":\#(disabledState)}"#
        let getBody = #"{"ownerId":"owner-1","ownerEmail":"owner@example.com","timeZone":"America/Los_Angeles","state":null}"#
        StubURLProtocol.prime([], paths: [
            "/api/mobile/v1/calendars": [
                .success(status: 200, body: Data(getBody.utf8)),
                .success(status: 200, body: Data(stateBody.utf8)),
                .success(status: 200, body: Data(stateBody.utf8)),
                .success(status: 200, body: Data(disabledBody.utf8)),
            ]
        ])
        let client = makeClient()
        let read = try await client.phoneCalendarSharing()
        XCTAssertEqual(read.ownerId, "owner-1")
        XCTAssertEqual(read.ownerEmail, "owner@example.com")
        XCTAssertNil(read.state)

        let calendar = SharedPhoneCalendar(id: "work", name: "Work", purpose: .commitments, timeZone: "America/Los_Angeles")
        let command = PhoneCalendarSharingCommandBody.configure(
            "enable", ownerId: "owner-1", publisherId: "publisher-1", expectedGeneration: 0,
            mutationId: "mutation-1", calendars: [calendar]
        )
        let configured = try await client.configurePhoneCalendarSharing(command)
        XCTAssertTrue(configured.ok)
        XCTAssertEqual(configured.state.generation, 1)

        let snapshot = PhoneCalendarSnapshotInput(
            timeMin: "2026-10-15T07:00:00Z", timeMax: "2026-12-07T08:00:00Z",
            capturedAt: "2026-10-22T12:00:00Z", selectionRevision: 1, complete: true, truncated: false,
            sourceAvailability: [.init(calendarId: "work", status: .available, complete: true, reason: nil)],
            timeZone: "America/Los_Angeles", calendars: [calendar],
            events: [.init(eventId: "work:event:1", calendarId: "work", providerExternalIdentifier: "provider-event-id",
                           status: "confirmed", calendarTimeZone: "America/Los_Angeles", ownerParticipant: nil,
                           iCalUID: nil, originalStartTime: nil, summary: "Planning", location: "Room 2",
                           start: "2026-10-23T16:00:00Z", end: "2026-10-23T17:00:00Z", allDay: false, blocksTime: true)]
        )
        _ = try await client.publishPhoneCalendarSnapshot(
            ownerId: "owner-1", publisherId: "publisher-1", generation: 1, snapshot: snapshot
        )
        let removed = try await client.revokePhoneCalendarSharing(.init(
            ownerId: "owner-1", publisherId: "publisher-1", generation: 0,
            cancelPendingMutationId: "mutation-1"
        ))
        XCTAssertFalse(removed.state.enabled)

        XCTAssertEqual(StubURLProtocol.attempts, ["GET", "POST", "PUT", "DELETE"])
        XCTAssertEqual(StubURLProtocol.urls.map(\.path), Array(repeating: "/api/mobile/v1/calendars", count: 4))
        let post = try XCTUnwrap(try JSONSerialization.jsonObject(with: StubURLProtocol.bodies[1]) as? [String: Any])
        XCTAssertEqual(post["ownerId"] as? String, "owner-1")
        XCTAssertEqual(post["mutationId"] as? String, "mutation-1")
        XCTAssertEqual(post["expectedGeneration"] as? Int, 0)
        let put = try XCTUnwrap(try JSONSerialization.jsonObject(with: StubURLProtocol.bodies[2]) as? [String: Any])
        XCTAssertEqual(put["ownerId"] as? String, "owner-1")
        XCTAssertEqual(put["generation"] as? Int, 1)
        let sentSnapshot = try XCTUnwrap(put["snapshot"] as? [String: Any])
        let sentEvent = try XCTUnwrap((sentSnapshot["events"] as? [[String: Any]])?.first)
        XCTAssertEqual(sentEvent["providerExternalIdentifier"] as? String, "provider-event-id")
        XCTAssertNil(sentEvent["iCalUID"])
        let delete = try XCTUnwrap(try JSONSerialization.jsonObject(with: StubURLProtocol.bodies[3]) as? [String: Any])
        XCTAssertEqual(delete["ownerId"] as? String, "owner-1")
        XCTAssertEqual(delete["generation"] as? Int, 0)
        XCTAssertEqual(delete["cancelPendingMutationId"] as? String, "mutation-1")
    }

    func testPhoneCalendarSharingPreservesConflictStateFrom409() async throws {
        let response = #"{"ok":false,"error":"publisher_conflict","state":{"version":1,"ownerId":"owner-1","publisherId":"other-device","generation":3,"enabled":true,"consentVersion":1,"calendars":[],"updatedAt":"2026-10-22T12:00:00Z"}}"#
        StubURLProtocol.prime([], paths: [
            "/api/mobile/v1/calendars": [.success(status: 409, body: Data(response.utf8))]
        ])
        let result = try await makeClient().configurePhoneCalendarSharing(.configure(
            "enable", ownerId: "owner-1", publisherId: "publisher-1", expectedGeneration: 0,
            mutationId: "mutation-1", calendars: [.init(id: "work", name: "Work", purpose: .unspecified)]
        ))
        XCTAssertFalse(result.ok)
        XCTAssertEqual(result.error, "publisher_conflict")
        XCTAssertEqual(result.state.publisherId, "other-device")
        XCTAssertEqual(result.state.generation, 3)
    }

    func testPhoneCalendarSnapshotFreshnessRequiresRecentCompleteFullWindow() {
        let now = ISO8601DateFormatter().date(from: "2026-10-22T19:00:00Z")!
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "America/Los_Angeles")!
        let today = calendar.startOfDay(for: now)
        let min = calendar.date(byAdding: .day, value: -7, to: today)!
        let max = calendar.date(byAdding: .day, value: 46, to: today)!
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        func state(received: String?, captured: String? = nil, complete: Bool, truncated: Bool, lower: Date = min, upper: Date = max) -> PhoneCalendarSharingState {
            .init(version: 1, ownerId: "owner-1", publisherId: "publisher-1", generation: 1, enabled: true,
                  consentVersion: 1, calendars: [], updatedAt: formatter.string(from: now), capturedAt: captured,
                  receivedAt: received, timeMin: formatter.string(from: lower), timeMax: formatter.string(from: upper),
                  complete: complete, truncated: truncated, mutationId: nil)
        }

        XCTAssertEqual(PhoneCalendarSnapshotFreshness.evaluate(state(received: nil, complete: true, truncated: false), ownerTimeZone: "America/Los_Angeles", now: now), .notSent)
        XCTAssertEqual(PhoneCalendarSnapshotFreshness.evaluate(state(received: formatter.string(from: now.addingTimeInterval(-31 * 60)), captured: formatter.string(from: now.addingTimeInterval(-31 * 60)), complete: true, truncated: false), ownerTimeZone: "America/Los_Angeles", now: now), .stale)
        XCTAssertEqual(PhoneCalendarSnapshotFreshness.evaluate(state(received: formatter.string(from: now), captured: formatter.string(from: now), complete: false, truncated: true), ownerTimeZone: "America/Los_Angeles", now: now), .incomplete)
        XCTAssertEqual(PhoneCalendarSnapshotFreshness.evaluate(state(received: formatter.string(from: now), captured: formatter.string(from: now), complete: true, truncated: false, lower: min.addingTimeInterval(1)), ownerTimeZone: "America/Los_Angeles", now: now), .incomplete)
        XCTAssertEqual(PhoneCalendarSnapshotFreshness.evaluate(state(received: formatter.string(from: now), captured: formatter.string(from: now.addingTimeInterval(-31 * 60)), complete: true, truncated: false), ownerTimeZone: "America/Los_Angeles", now: now), .stale,
                       "A recent server receipt cannot make an old device capture current")
        XCTAssertEqual(PhoneCalendarSnapshotFreshness.evaluate(state(received: formatter.string(from: now), captured: nil, complete: true, truncated: false), ownerTimeZone: "America/Los_Angeles", now: now), .incomplete)
        XCTAssertEqual(PhoneCalendarSnapshotFreshness.evaluate(state(received: formatter.string(from: now), captured: formatter.string(from: now), complete: true, truncated: false), ownerTimeZone: "America/Los_Angeles", now: now), .current)
        XCTAssertEqual(PhoneCalendarSnapshotFreshness.evaluate(state(received: formatter.string(from: now), captured: formatter.string(from: now.addingTimeInterval(60)), complete: true, truncated: false), ownerTimeZone: "America/Los_Angeles", now: now), .stale,
                       "A future capture timestamp cannot be made current by a fresh receipt")
        XCTAssertEqual(PhoneCalendarSnapshotFreshness.evaluate(state(received: formatter.string(from: now.addingTimeInterval(60)), captured: formatter.string(from: now), complete: true, truncated: false), ownerTimeZone: "America/Los_Angeles", now: now), .stale,
                       "A future server receipt cannot make a snapshot current")
    }

    func testPhoneCalendarSnapshotWindowUsesOwnerZoneAndExclusiveUpperBound() {
        let result = PhoneCalendarSnapshotWindowFormatter.format(
            timeMin: "2026-10-22T00:00:00Z",
            timeMax: "2026-10-24T07:00:00Z",
            ownerTimeZone: "America/Los_Angeles",
            locale: Locale(identifier: "en_US_POSIX")
        )
        XCTAssertEqual(result, "Snapshot window: Oct 21, 2026 through Oct 23, 2026 inclusive; exclusive end Oct 24, 2026 at 12:00 AM PDT (America/Los_Angeles).")
        XCTAssertFalse(result?.contains("Oct 22, 2026 through Oct 24") == true,
                        "The window must not use a Tokyo/device-zone rendering for a Los Angeles owner")
    }
}

@MainActor
private final class AppModelCardFormSessionIdentityStore: CardFormSessionIdentityStore {
    private(set) var readRequests: [(serverIdentity: String, ownerId: String)] = []
    private(set) var rotationRequests: [(serverIdentity: String, ownerId: String, expectedSessionId: String)] = []
    private var sessionId: String

    init(sessionId: String) { self.sessionId = sessionId }

    func readOrCreate(serverIdentity: String, ownerId: String) throws -> String {
        readRequests.append((serverIdentity, ownerId))
        return sessionId
    }

    func rotate(serverIdentity: String, ownerId: String, expected: String) throws {
        guard sessionId == expected else { throw CardFormMobileSessionError.sessionChanged }
        rotationRequests.append((serverIdentity, ownerId, expected))
        sessionId = UUID().uuidString.lowercased()
    }
}

private actor AppModelCardFormDraftMemoryStorage: CardFormDraftStorage {
    struct Partition: Equatable, Sendable {
        let ownerId: String
        let sessionId: String
    }

    private var rows: [CardFormScope: CardFormDraft] = [:]
    private var listRequests: [Partition] = []
    private var clearRequests: [Partition] = []

    func load(scope: CardFormScope) async throws -> CardFormDraft? { rows[scope] }
    func save(_ draft: CardFormDraft) async throws { rows[draft.scope] = draft }

    func listScopes(ownerId: String, sessionId: String) async throws -> [CardFormScope] {
        listRequests.append(Partition(ownerId: ownerId, sessionId: sessionId))
        return rows.keys.filter { $0.ownerId == ownerId && $0.sessionId == sessionId }
    }

    func clear(ownerId: String, sessionId: String) async throws {
        clearRequests.append(Partition(ownerId: ownerId, sessionId: sessionId))
        rows = rows.filter { $0.key.ownerId != ownerId || $0.key.sessionId != sessionId }
    }

    func listedPartitions() -> [Partition] { listRequests }
    func clearedPartitions() -> [Partition] { clearRequests }
    func scopes() -> [CardFormScope] { Array(rows.keys) }
    func draft(scope: CardFormScope) -> CardFormDraft? { rows[scope] }
}

@MainActor
private final class PhoneCalendarSharingMemoryRecordStore: PhoneCalendarSharingRecordStore {
    private(set) var records: [String: PhoneCalendarSharingLocalRecord] = [:]
    var failNextSave = false
    var isReadable = true

    func load(scope: String) -> PhoneCalendarSharingLocalRecord? { isReadable ? records[scope] : nil }
    func save(_ record: PhoneCalendarSharingLocalRecord, scope: String) -> Bool {
        if failNextSave { failNextSave = false; return false }
        records[scope] = record
        return true
    }
}

@MainActor
private final class PhoneCalendarSharingFixtureSource: PhoneCalendarSource {
    var access: PhoneCalendarAccess = .fullAccess
    var availableCalendars: [PhoneCalendar] = [.init(id: "work", title: "Work", account: "Personal")]
    var sharedEvents: [PhoneCalendarShareEvent] = []
    private(set) var shareQueryCount = 0
    private(set) var shareIntervals: [DateInterval] = []

    func requestAccess() async throws -> Bool { true }
    func calendars() -> [PhoneCalendar] { availableCalendars }
    func events(in interval: DateInterval, calendarIDs: Set<String>) -> [PhoneCalendarEvent] { [] }
    func shareEvents(in interval: DateInterval, calendarIDs: Set<String>, verifiedOwnerEmail: String) -> [PhoneCalendarShareEvent] {
        shareQueryCount += 1
        shareIntervals.append(interval)
        return sharedEvents
    }
}

extension APIClientRetryTests {
    private func phoneCalendarState(
        owner: String = "owner-1", publisher: String? = "publisher-1", generation: Int,
        enabled: Bool, calendars: [SharedPhoneCalendar] = [], mutationId: String? = nil
    ) -> PhoneCalendarSharingState {
        .init(version: 1, ownerId: owner, publisherId: publisher, generation: generation,
              enabled: enabled, consentVersion: enabled ? 1 : 0, calendars: calendars,
              updatedAt: "2026-10-22T12:00:00Z", capturedAt: nil, receivedAt: nil,
              timeMin: nil, timeMax: nil, complete: nil, truncated: nil, mutationId: mutationId)
    }

    private func phoneCalendarRead(
        _ state: PhoneCalendarSharingState?, owner: String = "owner-1",
        timeZone: String = "America/Los_Angeles"
    ) throws -> Data {
        try JSONEncoder().encode(PhoneCalendarSharingRead(
            ownerId: owner, ownerEmail: "owner@example.test", timeZone: timeZone, state: state
        ))
    }

    private func phoneCalendarMutation(_ state: PhoneCalendarSharingState, ok: Bool = true) throws -> Data {
        let encodedState = try JSONSerialization.jsonObject(with: JSONEncoder().encode(state))
        return try JSONSerialization.data(withJSONObject: ["ok": ok, "state": encodedState])
    }

    private func phoneCalendarScope(baseURL: String = "https://assistant.test", owner: String = "owner-1") -> String {
        let normalized = baseURL.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        let digest = SHA256.hash(data: Data("\(normalized)|\(owner)".utf8))
        return digest.map { String(format: "%02x", $0) }.joined()
    }

    private func waitForHeldCalendarRequest() async throws {
        let deadline = ContinuousClock.now + .seconds(2)
        while !StubURLProtocol.isHoldingResponse(path: "/api/mobile/v1/calendars"), ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(10))
        }
        XCTAssertTrue(StubURLProtocol.isHoldingResponse(path: "/api/mobile/v1/calendars"))
    }

    @MainActor
    func testStopDuringPendingInitialEnableCancelsLateAcknowledgement() async throws {
        let store = PhoneCalendarSharingMemoryRecordStore()
        let source = PhoneCalendarSharingFixtureSource()
        let scope = phoneCalendarScope()
        _ = store.save(.init(publisherId: "publisher-1", generation: 0, pendingMutation: nil,
                         pendingRevocation: nil, lastRead: nil, lastState: nil), scope: scope)
        let enabled = phoneCalendarState(generation: 1, enabled: true,
                                         calendars: [.init(id: "work", name: "Work", purpose: .commitments, timeZone: nil)])
        let disabled = phoneCalendarState(generation: 2, enabled: false)
        StubURLProtocol.prime([], paths: [
            "/api/mobile/v1/calendars": [
                .success(status: 200, body: try phoneCalendarRead(nil)),
                .heldCalendarConfigureAcknowledgement(status: 200, body: try phoneCalendarMutation(enabled)),
                .success(status: 200, body: try phoneCalendarMutation(disabled))
            ]
        ])
        let coordinator = PhoneCalendarSharingCoordinator(source: source, recordStore: store)
        let client = makeClient()
        await coordinator.refresh(client: client, expectedOwnerID: "owner-1", publishIfEnabled: false)
        let enabling = Task {
            await coordinator.enable(client: client, expectedOwnerID: "owner-1", selectedCalendars: [
                .init(id: "work", name: "Work", purpose: .commitments, timeZone: nil)
            ])
        }
        try await waitForHeldCalendarRequest()
        XCTAssertTrue(coordinator.hasPendingMutation)
        await coordinator.disable(client: client, expectedOwnerID: "owner-1")
        XCTAssertFalse(coordinator.isSharingEnabled, "A saved local revocation hides the stale enabled state immediately")
        XCTAssertFalse(coordinator.hasPendingRemoval, "The DELETE was acknowledged")
        StubURLProtocol.releaseHeldResponse(path: "/api/mobile/v1/calendars")
        await enabling.value
        XCTAssertFalse(coordinator.isSharingEnabled, "The late POST acknowledgement cannot restore sharing")
        XCTAssertEqual(StubURLProtocol.requests.map { $0.0 }, ["GET", "POST", "DELETE"])
    }

    @MainActor
    func testFailedStopSaveDuringInitialEnableRetainsCancellationToken() async throws {
        let owner = "owner-initial-stop-save"
        let scope = phoneCalendarScope(owner: owner)
        let pauseKey = "assistant.phoneCalendarSharing.permissionPause.\(scope)"
        defer { UserDefaults.standard.removeObject(forKey: pauseKey) }
        let store = PhoneCalendarSharingMemoryRecordStore()
        let source = PhoneCalendarSharingFixtureSource()
        _ = store.save(.init(publisherId: "publisher-initial-stop-save", generation: 0,
                             pendingMutation: nil, pendingRevocation: nil, lastRead: nil, lastState: nil), scope: scope)
        let work = SharedPhoneCalendar(id: "work", name: "Work", purpose: .commitments, timeZone: nil)
        let enabled = phoneCalendarState(owner: owner, publisher: "publisher-initial-stop-save", generation: 1,
                                         enabled: true, calendars: [work])
        let disabled = phoneCalendarState(owner: owner, publisher: "publisher-initial-stop-save", generation: 2,
                                          enabled: false)
        StubURLProtocol.prime([], paths: [
            "/api/mobile/v1/calendars": [
                .success(status: 200, body: try phoneCalendarRead(nil, owner: owner)),
                .heldCalendarConfigureAcknowledgement(status: 200, body: try phoneCalendarMutation(enabled)),
                .success(status: 200, body: try phoneCalendarRead(enabled, owner: owner)),
                .success(status: 200, body: try phoneCalendarMutation(disabled))
            ]
        ])
        let client = makeClient()
        let coordinator = PhoneCalendarSharingCoordinator(source: source, recordStore: store)
        await coordinator.refresh(client: client, expectedOwnerID: owner, publishIfEnabled: false)
        let enabling = Task {
            await coordinator.enable(client: client, expectedOwnerID: owner, selectedCalendars: [work])
        }
        try await waitForHeldCalendarRequest()
        let pendingMutationID = try XCTUnwrap(store.load(scope: scope)?.pendingMutation?.body.mutationId)

        store.failNextSave = true
        await coordinator.disable(client: client, expectedOwnerID: owner)
        XCTAssertTrue(coordinator.requiresPermissionReview)
        XCTAssertTrue(coordinator.hasPendingMutation, "Failed Stop persistence keeps the held initial POST cancellation token")
        XCTAssertTrue(coordinator.canStopSharing)
        XCTAssertFalse(coordinator.hasPendingRemoval, "The failed local write is not described as a queued removal")
        XCTAssertTrue(UserDefaults.standard.bool(forKey: pauseKey))
        XCTAssertEqual(source.shareQueryCount, 0)
        XCTAssertEqual(StubURLProtocol.requests.map { $0.0 }, ["GET", "POST"], "No DELETE is sent before revocation metadata is durably saved")

        StubURLProtocol.releaseHeldResponse(path: "/api/mobile/v1/calendars")
        await enabling.value
        XCTAssertTrue(coordinator.requiresPermissionReview, "A late enable acknowledgment cannot clear the Stop pause")
        XCTAssertTrue(coordinator.hasPendingMutation)
        XCTAssertEqual(source.shareQueryCount, 0, "The late enable acknowledgment cannot query event contents")

        let relaunched = PhoneCalendarSharingCoordinator(source: source, recordStore: store)
        await relaunched.refresh(client: client, expectedOwnerID: owner, publishIfEnabled: true)
        XCTAssertTrue(relaunched.requiresPermissionReview)
        XCTAssertTrue(relaunched.hasPendingMutation)
        XCTAssertTrue(relaunched.canStopSharing)
        XCTAssertEqual(source.shareQueryCount, 0, "Relaunch does not query or upload while the pause fence is present")

        await relaunched.disable(client: client, expectedOwnerID: owner)
        XCTAssertFalse(relaunched.hasPendingRemoval)
        XCTAssertFalse(relaunched.requiresPermissionReview, "Confirmed server removal clears the local pause fence")
        XCTAssertEqual(source.shareQueryCount, 0)
        XCTAssertEqual(StubURLProtocol.requests.map { $0.0 }, ["GET", "POST", "GET", "DELETE"])
        let deleteBody = try XCTUnwrap(JSONSerialization.jsonObject(with: StubURLProtocol.requests.last!.3) as? [String: Any])
        XCTAssertEqual(deleteBody["cancelPendingMutationId"] as? String, pendingMutationID)
        XCTAssertEqual(deleteBody["generation"] as? Int, 1)
    }

    @MainActor
    func testSamePublisherStopGenerationConflictRequiresExplicitRetry() async throws {
        let owner = "owner-stop-conflict"
        let scope = phoneCalendarScope(owner: owner)
        let pauseKey = "assistant.phoneCalendarSharing.permissionPause.\(scope)"
        defer { UserDefaults.standard.removeObject(forKey: pauseKey) }
        let work = SharedPhoneCalendar(id: "work", name: "Work", purpose: .commitments, timeZone: nil)
        let initial = phoneCalendarState(owner: owner, publisher: "same-phone", generation: 4,
                                         enabled: true, calendars: [work])
        let advanced = phoneCalendarState(owner: owner, publisher: "same-phone", generation: 5,
                                          enabled: true, calendars: [work])
        let removed = phoneCalendarState(owner: owner, publisher: "same-phone", generation: 6, enabled: false)
        let store = PhoneCalendarSharingMemoryRecordStore()
        _ = store.save(.init(publisherId: "same-phone", generation: 4, pendingMutation: nil,
                             pendingRevocation: nil, lastRead: nil, lastState: initial), scope: scope)
        StubURLProtocol.prime([], paths: [
            "/api/mobile/v1/calendars": [
                .success(status: 200, body: try phoneCalendarRead(initial, owner: owner)),
                .success(status: 409, body: try phoneCalendarMutation(advanced, ok: false)),
                .success(status: 200, body: try phoneCalendarRead(advanced, owner: owner)),
                .success(status: 200, body: try phoneCalendarMutation(removed))
            ]
        ])
        let source = PhoneCalendarSharingFixtureSource()
        let client = makeClient()
        let coordinator = PhoneCalendarSharingCoordinator(source: source, recordStore: store)
        await coordinator.refresh(client: client, expectedOwnerID: owner, publishIfEnabled: false)
        await coordinator.disable(client: client, expectedOwnerID: owner)
        XCTAssertNil(store.load(scope: scope)?.pendingRevocation,
                      "The stale DELETE is retired after the server confirms a newer same-publisher generation")
        XCTAssertEqual(store.load(scope: scope)?.generation, 5)
        XCTAssertFalse(coordinator.isSharingEnabled)
        XCTAssertTrue(coordinator.requiresPermissionReview)
        XCTAssertTrue(coordinator.canStopSharing, "The explicit Stop action can use the new generation")

        await coordinator.refresh(client: client, expectedOwnerID: owner, publishIfEnabled: true)
        XCTAssertFalse(coordinator.hasPendingRemoval)
        XCTAssertTrue(coordinator.requiresPermissionReview)
        XCTAssertEqual(StubURLProtocol.requests.map { $0.0 }, ["GET", "DELETE", "GET"],
                       "Foreground refresh must not automatically retry a conflicted DELETE")
        XCTAssertEqual(source.shareQueryCount, 0, "The paused roster is never queried while removal needs explicit retry")

        await coordinator.disable(client: client, expectedOwnerID: owner)
        XCTAssertFalse(coordinator.hasPendingRemoval)
        XCTAssertFalse(coordinator.requiresPermissionReview)
        XCTAssertEqual(source.shareQueryCount, 0)
        XCTAssertEqual(StubURLProtocol.requests.map { $0.0 }, ["GET", "DELETE", "GET", "DELETE"])
        let retriedBody = try XCTUnwrap(JSONSerialization.jsonObject(with: StubURLProtocol.requests.last!.3) as? [String: Any])
        XCTAssertEqual(retriedBody["generation"] as? Int, 5)
    }

    @MainActor
    func testOfflineStopForCommittedInitialEnableKeepsCancellationToken() async throws {
        let owner = "owner-offline-initial-stop"
        let scope = phoneCalendarScope(owner: owner)
        let mutationID = "initial-enable-mutation"
        let work = SharedPhoneCalendar(id: "work", name: "Work", purpose: .commitments, timeZone: nil)
        let committed = phoneCalendarState(owner: owner, publisher: "initial-publisher", generation: 1,
                                           enabled: true, calendars: [work], mutationId: mutationID)
        let disabled = phoneCalendarState(owner: owner, publisher: "initial-publisher", generation: 2, enabled: false)
        let pending = PendingPhoneCalendarRevocation(
            baseURL: "https://assistant.test", ownerId: owner, ownerEmail: "owner@example.test",
            publisherId: "initial-publisher", expectedGeneration: 0, tombstoneGeneration: 1,
            cancelPendingMutationId: mutationID
        )
        let store = PhoneCalendarSharingMemoryRecordStore()
        _ = store.save(.init(publisherId: "initial-publisher", generation: 0, pendingMutation: nil,
                             pendingRevocation: pending, lastRead: nil, lastState: nil), scope: scope)
        StubURLProtocol.prime([], paths: [
            "/api/mobile/v1/calendars": [
                .success(status: 200, body: try phoneCalendarRead(committed, owner: owner)),
                .success(status: 200, body: try phoneCalendarMutation(disabled))
            ]
        ])
        let source = PhoneCalendarSharingFixtureSource()
        let coordinator = PhoneCalendarSharingCoordinator(source: source, recordStore: store)
        await coordinator.refresh(client: makeClient(), expectedOwnerID: owner, publishIfEnabled: true)
        XCTAssertFalse(coordinator.hasPendingRemoval)
        XCTAssertFalse(coordinator.isSharingEnabled)
        XCTAssertEqual(source.shareQueryCount, 0)
        XCTAssertEqual(StubURLProtocol.requests.map { $0.0 }, ["GET", "DELETE"],
                       "A committed initial enable is canceled instead of being retired as a stale Stop")
        let deleteBody = try XCTUnwrap(JSONSerialization.jsonObject(with: StubURLProtocol.requests.last!.3) as? [String: Any])
        XCTAssertEqual(deleteBody["generation"] as? Int, 0)
        XCTAssertEqual(deleteBody["cancelPendingMutationId"] as? String, mutationID)
    }

    @MainActor
    func testStopDuringPendingSnapshotMakesLatePutNonAuthoritative() async throws {
        let store = PhoneCalendarSharingMemoryRecordStore()
        let source = PhoneCalendarSharingFixtureSource()
        _ = store.save(.init(publisherId: "publisher-1", generation: 0, pendingMutation: nil,
                         pendingRevocation: nil, lastRead: nil, lastState: nil), scope: phoneCalendarScope())
        let roster = [SharedPhoneCalendar(id: "work", name: "Work", purpose: .commitments, timeZone: nil)]
        let enabled = phoneCalendarState(generation: 1, enabled: true, calendars: roster)
        let disabled = phoneCalendarState(generation: 2, enabled: false)
        StubURLProtocol.prime([], paths: [
            "/api/mobile/v1/calendars": [
                .success(status: 200, body: try phoneCalendarRead(nil)),
                .calendarConfigureAcknowledgement(status: 200, body: try phoneCalendarMutation(enabled)),
                .held(status: 200, body: try phoneCalendarMutation(enabled)),
                .success(status: 200, body: try phoneCalendarMutation(disabled))
            ]
        ])
        let coordinator = PhoneCalendarSharingCoordinator(source: source, recordStore: store)
        let client = makeClient()
        await coordinator.refresh(client: client, expectedOwnerID: "owner-1", publishIfEnabled: false)
        let enabling = Task {
            await coordinator.enable(client: client, expectedOwnerID: "owner-1", selectedCalendars: roster)
        }
        try await waitForHeldCalendarRequest()
        XCTAssertEqual(source.shareQueryCount, 1, "The explicit enable queries the selected source")
        await coordinator.disable(client: client, expectedOwnerID: "owner-1")
        StubURLProtocol.releaseHeldResponse(path: "/api/mobile/v1/calendars")
        await enabling.value
        XCTAssertFalse(coordinator.isSharingEnabled)
        XCTAssertEqual(StubURLProtocol.requests.map { $0.0 }, ["GET", "POST", "PUT", "DELETE"])
    }

    @MainActor
    func testOfflineDeleteReplaysAfterRestartOnlyForSameOwnerAndServer() async throws {
        let store = PhoneCalendarSharingMemoryRecordStore()
        let state = phoneCalendarState(generation: 1, enabled: true,
                                       calendars: [.init(id: "work", name: "Work", purpose: .commitments, timeZone: nil)])
        _ = store.save(.init(publisherId: "publisher-1", generation: 1, pendingMutation: nil,
                             pendingRevocation: nil, lastRead: nil, lastState: state), scope: phoneCalendarScope())
        StubURLProtocol.prime([], paths: [
            "/api/mobile/v1/calendars": [
                .success(status: 200, body: try phoneCalendarRead(state)),
                .success(status: 500, body: Data()),
                .success(status: 200, body: try phoneCalendarRead(state)),
                .success(status: 200, body: try phoneCalendarMutation(phoneCalendarState(generation: 2, enabled: false)))
            ]
        ])
        let first = PhoneCalendarSharingCoordinator(source: PhoneCalendarSharingFixtureSource(), recordStore: store)
        let client = makeClient()
        await first.refresh(client: client, expectedOwnerID: "owner-1", publishIfEnabled: false)
        await first.disable(client: client, expectedOwnerID: "owner-1")
        XCTAssertTrue(first.hasPendingRemoval)
        let relaunched = PhoneCalendarSharingCoordinator(source: PhoneCalendarSharingFixtureSource(), recordStore: store)
        await relaunched.refresh(client: client, expectedOwnerID: "owner-1", publishIfEnabled: false)
        XCTAssertFalse(relaunched.hasPendingRemoval)
        XCTAssertFalse(relaunched.isSharingEnabled)
        XCTAssertEqual(StubURLProtocol.requests.filter { $0.0 == "DELETE" }.count, 2)
    }

    @MainActor
    func testPendingRemovalDoesNotCrossServerOwnerOrLogoutBoundary() async throws {
        let store = PhoneCalendarSharingMemoryRecordStore()
        let pending = PendingPhoneCalendarRevocation(
            baseURL: "https://assistant.test", ownerId: "owner-1", ownerEmail: "owner@example.test",
            publisherId: "publisher-1", expectedGeneration: 0, tombstoneGeneration: 1,
            cancelPendingMutationId: "mutation-1"
        )
        _ = store.save(.init(publisherId: "publisher-1", generation: 0, pendingMutation: nil,
                         pendingRevocation: pending, lastRead: nil, lastState: nil), scope: phoneCalendarScope())
        let state = phoneCalendarState(generation: 1, enabled: false)
        StubURLProtocol.prime([], paths: [
            "/api/mobile/v1/calendars": [
                .success(status: 200, body: try phoneCalendarRead(state)),
                .success(status: 200, body: try phoneCalendarRead(
                    phoneCalendarState(owner: "owner-2", publisher: nil, generation: 0, enabled: false), owner: "owner-2"
                ))
            ]
        ])
        let coordinator = PhoneCalendarSharingCoordinator(source: PhoneCalendarSharingFixtureSource(), recordStore: store)
        let sameCredentialsOtherServer = makeClient().replacingConfiguration(
            APIConfiguration(baseURL: URL(string: "https://other-assistant.test")!, token: "t")
        )
        await coordinator.refresh(client: sameCredentialsOtherServer, expectedOwnerID: "owner-1", publishIfEnabled: false)
        XCTAssertTrue(StubURLProtocol.requests.last?.1.host == "other-assistant.test")
        coordinator.cancelInFlightBinding()
        await coordinator.refresh(client: makeClient(), expectedOwnerID: "owner-2", publishIfEnabled: false)
        XCTAssertEqual(StubURLProtocol.requests.map { $0.0 }, ["GET", "GET"], "The previous owner's tombstone is not replayed after logout, owner change, or server change")
        XCTAssertNotNil(store.load(scope: phoneCalendarScope())?.pendingRevocation)
    }

    @MainActor
    func testCancelledDelayedSharingReadDoesNotLatchBusyAcrossOwnerChange() async throws {
        StubURLProtocol.prime([], paths: [
            "/api/mobile/v1/calendars": [
                .held(status: 200, body: try phoneCalendarRead(nil, owner: "owner-1")),
                .success(status: 200, body: try phoneCalendarRead(nil, owner: "owner-2"))
            ]
        ])
        let coordinator = PhoneCalendarSharingCoordinator(
            source: PhoneCalendarSharingFixtureSource(), recordStore: PhoneCalendarSharingMemoryRecordStore()
        )
        let client = makeClient()
        let oldOwnerRead = Task {
            await coordinator.refresh(client: client, expectedOwnerID: "owner-1", publishIfEnabled: false)
        }
        try await waitForHeldCalendarRequest()
        coordinator.cancelInFlightBinding()
        await coordinator.refresh(client: client, expectedOwnerID: "owner-2", publishIfEnabled: false)
        StubURLProtocol.releaseHeldResponse(path: "/api/mobile/v1/calendars")
        await oldOwnerRead.value
        XCTAssertEqual(coordinator.serverRead?.ownerId, "owner-2")
        XCTAssertTrue(coordinator.isOwnerVerified)
        XCTAssertFalse(coordinator.isWorking, "The canceled request releases only its own busy token")
        XCTAssertEqual(StubURLProtocol.requests.filter { $0.0 == "GET" }.count, 2)
    }

    @MainActor
    func testReplaceConflictDoesNotPublishOrClaimSnapshotSynced() async throws {
        let otherDevice = phoneCalendarState(owner: "owner-1", publisher: "other-device", generation: 4,
                                             enabled: true,
                                             calendars: [.init(id: "work", name: "Work", purpose: .reference, timeZone: nil)])
        StubURLProtocol.prime([], paths: [
            "/api/mobile/v1/calendars": [
                .success(status: 200, body: try phoneCalendarRead(otherDevice)),
                .success(status: 409, body: try phoneCalendarMutation(otherDevice, ok: false))
            ]
        ])
        let coordinator = PhoneCalendarSharingCoordinator(source: PhoneCalendarSharingFixtureSource(), recordStore: PhoneCalendarSharingMemoryRecordStore())
        let client = makeClient()
        await coordinator.refresh(client: client, expectedOwnerID: "owner-1", publishIfEnabled: false)
        let reviewed = try XCTUnwrap(coordinator.replacementBaseline)
        await coordinator.enable(client: client, expectedOwnerID: "owner-1", command: "replace", selectedCalendars: [
            .init(id: "work", name: "Work", purpose: .commitments, timeZone: nil)
        ], replacementBaseline: reviewed)
        XCTAssertTrue(coordinator.requiresReplace)
        XCTAssertTrue(coordinator.errorMessage?.contains("changed on the server") == true)
        XCTAssertEqual(StubURLProtocol.requests.map { $0.0 }, ["GET", "POST"], "A rejected replacement cannot upload a snapshot")
        XCTAssertFalse(coordinator.statusMessage?.contains("up to date") == true)
    }

    @MainActor
    func testReplacementReviewCannotUseANewerObservedGeneration() async throws {
        let coordinator = PhoneCalendarSharingCoordinator(
            source: PhoneCalendarSharingFixtureSource(), recordStore: PhoneCalendarSharingMemoryRecordStore()
        )
        let client = makeClient()
        let calendar = SharedPhoneCalendar(id: "work", name: "Work", purpose: .commitments, timeZone: nil)
        StubURLProtocol.prime([], paths: [
            "/api/mobile/v1/calendars": [
                .success(status: 200, body: try phoneCalendarRead(
                    phoneCalendarState(publisher: "old-phone", generation: 4, enabled: true, calendars: [calendar])
                )),
                .success(status: 200, body: try phoneCalendarRead(
                    phoneCalendarState(publisher: "old-phone", generation: 5, enabled: true, calendars: [calendar])
                ))
            ]
        ])
        await coordinator.refresh(client: client, expectedOwnerID: "owner-1", publishIfEnabled: false)
        let reviewed = try XCTUnwrap(coordinator.replacementBaseline)
        await coordinator.refresh(client: client, expectedOwnerID: "owner-1", publishIfEnabled: false)
        await coordinator.enable(client: client, expectedOwnerID: "owner-1", command: "replace",
                                 selectedCalendars: [calendar], replacementBaseline: reviewed)
        XCTAssertEqual(StubURLProtocol.requests.map { $0.0 }, ["GET", "GET"])
        XCTAssertEqual(coordinator.replacementBaseline?.generation, 5)
        XCTAssertTrue(coordinator.errorMessage?.contains("review replacement again") == true)
    }

    @MainActor
    func testPreviouslySelectedMissingCalendarIsRetainedButNewMissingCalendarIsRejected() async throws {
        let source = PhoneCalendarSharingFixtureSource()
        let store = PhoneCalendarSharingMemoryRecordStore()
        let old = SharedPhoneCalendar(id: "old-calendar", name: "Old calendar", purpose: .reference, timeZone: nil)
        let work = SharedPhoneCalendar(id: "work", name: "Work", purpose: .commitments, timeZone: nil)
        let existing = phoneCalendarState(generation: 4, enabled: true, calendars: [work, old])
        let updated = phoneCalendarState(generation: 5, enabled: true, calendars: [work, old])
        _ = store.save(.init(publisherId: "publisher-1", generation: 4, pendingMutation: nil,
                             pendingRevocation: nil, lastRead: nil, lastState: existing), scope: phoneCalendarScope())
        StubURLProtocol.prime([], paths: [
            "/api/mobile/v1/calendars": [
                .success(status: 200, body: try phoneCalendarRead(existing)),
                .calendarConfigureAcknowledgement(status: 200, body: try phoneCalendarMutation(updated)),
                .success(status: 200, body: try phoneCalendarMutation(updated))
            ]
        ])
        let coordinator = PhoneCalendarSharingCoordinator(source: source, recordStore: store)
        let client = makeClient()
        await coordinator.refresh(client: client, expectedOwnerID: "owner-1", publishIfEnabled: false)
        await coordinator.enable(client: client, expectedOwnerID: "owner-1", command: "select", selectedCalendars: [work, old])

        let post = try XCTUnwrap(StubURLProtocol.requests.first { $0.0 == "POST" })
        let body = try XCTUnwrap(JSONSerialization.jsonObject(with: post.3) as? [String: Any])
        let postedCalendars = try XCTUnwrap(body["calendars"] as? [[String: Any]])
        XCTAssertEqual(Set(postedCalendars.compactMap { $0["id"] as? String }), ["work", "old-calendar"])
        XCTAssertEqual(source.shareQueryCount, 1, "A missing selected source is never queried from the local device")

        await coordinator.enable(client: client, expectedOwnerID: "owner-1", command: "select", selectedCalendars: [work, old,
            .init(id: "never-selected", name: "Unavailable", purpose: .reference, timeZone: nil)
        ])
        XCTAssertTrue(coordinator.errorMessage?.contains("no longer available") == true)
        XCTAssertEqual(StubURLProtocol.requests.map { $0.0 }, ["GET", "POST", "PUT"], "A newly selected unavailable ID is rejected")
    }

    @MainActor
    func testPermissionRevocationRemainsPausedAfterPermissionIsGrantedAgain() async throws {
        let scope = phoneCalendarScope()
        let pauseKey = "assistant.phoneCalendarSharing.permissionPause.\(scope)"
        UserDefaults.standard.removeObject(forKey: pauseKey)
        defer { UserDefaults.standard.removeObject(forKey: pauseKey) }
        let state = phoneCalendarState(
            publisher: "publisher-1", generation: 1, enabled: true,
            calendars: [.init(id: "work", name: "Work", purpose: .commitments, timeZone: nil)]
        )
        let store = PhoneCalendarSharingMemoryRecordStore()
        _ = store.save(.init(publisherId: "publisher-1", generation: 1, pendingMutation: nil,
                             pendingRevocation: nil, lastRead: nil, lastState: state), scope: scope)
        StubURLProtocol.prime([], paths: [
            "/api/mobile/v1/calendars": [
                .success(status: 200, body: try phoneCalendarRead(state)),
                .failure(URLError(.notConnectedToInternet)),
                .success(status: 200, body: try phoneCalendarRead(state))
            ]
        ])
        let source = PhoneCalendarSharingFixtureSource()
        let coordinator = PhoneCalendarSharingCoordinator(source: source, recordStore: store)
        let client = makeClient()
        await coordinator.refresh(client: client, expectedOwnerID: "owner-1", publishIfEnabled: false)
        source.access = .denied
        await coordinator.refresh(client: client, expectedOwnerID: "owner-1", publishIfEnabled: false)
        XCTAssertTrue(coordinator.requiresPermissionReview)
        XCTAssertTrue(coordinator.canStopSharing, "Permission pause must not hide removal for this installation's publisher")
        source.access = .fullAccess
        await coordinator.refresh(client: client, expectedOwnerID: "owner-1", publishIfEnabled: true)
        XCTAssertTrue(coordinator.requiresPermissionReview)
        XCTAssertEqual(StubURLProtocol.requests.map { $0.0 }, ["GET", "GET", "GET"],
                       "Restoring OS permission must not resume uploads without explicit calendar review")
        XCTAssertEqual(source.shareQueryCount, 0)
    }

    @MainActor
    func testNewInstallationRequiresReviewBeforeUsingKeychainPublisher() async throws {
        let state = phoneCalendarState(
            publisher: "publisher-1", generation: 1, enabled: true,
            calendars: [.init(id: "work", name: "Work", purpose: .commitments, timeZone: nil)]
        )
        let store = PhoneCalendarSharingMemoryRecordStore()
        var oldInstallation = PhoneCalendarSharingLocalRecord(
            publisherId: "publisher-1", generation: 1, pendingMutation: nil,
            pendingRevocation: nil, lastRead: nil, lastState: state
        )
        oldInstallation.installationID = "previous-installation"
        _ = store.save(oldInstallation, scope: phoneCalendarScope())
        StubURLProtocol.prime([], paths: [
            "/api/mobile/v1/calendars": [.success(status: 200, body: try phoneCalendarRead(state))]
        ])
        let source = PhoneCalendarSharingFixtureSource()
        let coordinator = PhoneCalendarSharingCoordinator(
            source: source, recordStore: store, installationID: "fresh-installation"
        )
        await coordinator.refresh(client: makeClient(), expectedOwnerID: "owner-1", publishIfEnabled: true)
        XCTAssertTrue(coordinator.requiresReplace)
        XCTAssertFalse(coordinator.isSharingEnabled)
        XCTAssertEqual(source.shareQueryCount, 0, "A new app installation must not inherit a Keychain opt-in silently")
        XCTAssertEqual(StubURLProtocol.requests.map { $0.0 }, ["GET"])
    }

    @MainActor
    func testFailedCalendarSelectionChangeDoesNotUploadPreviousRoster() async throws {
        let previous = [SharedPhoneCalendar(id: "work", name: "Work", purpose: .commitments, timeZone: nil)]
        let state = phoneCalendarState(publisher: "publisher-1", generation: 1, enabled: true, calendars: previous)
        let store = PhoneCalendarSharingMemoryRecordStore()
        _ = store.save(.init(publisherId: "publisher-1", generation: 1, pendingMutation: nil,
                             pendingRevocation: nil, lastRead: nil, lastState: state), scope: phoneCalendarScope())
        StubURLProtocol.prime([], paths: [
            "/api/mobile/v1/calendars": [
                .success(status: 200, body: try phoneCalendarRead(state)),
                .failure(URLError(.notConnectedToInternet))
            ]
        ])
        let source = PhoneCalendarSharingFixtureSource()
        source.availableCalendars.append(.init(id: "personal", title: "Personal", account: "Personal"))
        let coordinator = PhoneCalendarSharingCoordinator(source: source, recordStore: store)
        let client = makeClient()
        await coordinator.refresh(client: client, expectedOwnerID: "owner-1", publishIfEnabled: false)
        await coordinator.enable(client: client, expectedOwnerID: "owner-1", command: "select", selectedCalendars: [
            .init(id: "personal", name: "Personal", purpose: .reference)
        ])
        XCTAssertTrue(coordinator.hasPendingMutation, "The rejected selection remains pending for explicit resolution")
        XCTAssertEqual(StubURLProtocol.requests.map { $0.0 }, ["GET", "POST"],
                       "No PUT may upload the old enabled roster while the selected-roster change is unconfirmed")
        XCTAssertEqual(source.shareQueryCount, 0)
    }

    @MainActor
    func testFailedSecureSelectionSavePausesPreviousRosterUntilReview() async throws {
        let owner = "owner-selection-save-failure"
        let scope = phoneCalendarScope(owner: owner)
        let pauseKey = "assistant.phoneCalendarSharing.permissionPause.\(scope)"
        defer { UserDefaults.standard.removeObject(forKey: pauseKey) }
        let work = SharedPhoneCalendar(id: "work", name: "Work", purpose: .commitments, timeZone: nil)
        let remote = phoneCalendarState(owner: owner, publisher: "publisher-selection-save", generation: 1,
                                        enabled: true, calendars: [work])
        let store = PhoneCalendarSharingMemoryRecordStore()
        _ = store.save(.init(publisherId: "publisher-selection-save", generation: 1, pendingMutation: nil,
                             pendingRevocation: nil, lastRead: nil, lastState: remote), scope: scope)
        StubURLProtocol.prime([], paths: [
            "/api/mobile/v1/calendars": [
                .success(status: 200, body: try phoneCalendarRead(remote, owner: owner)),
                .success(status: 200, body: try phoneCalendarRead(remote, owner: owner)),
                .success(status: 200, body: try phoneCalendarRead(remote, owner: owner))
            ]
        ])
        let source = PhoneCalendarSharingFixtureSource()
        source.availableCalendars.append(.init(id: "personal", title: "Personal", account: "Personal"))
        let client = makeClient()
        let coordinator = PhoneCalendarSharingCoordinator(source: source, recordStore: store)
        await coordinator.refresh(client: client, expectedOwnerID: owner, publishIfEnabled: false)

        store.failNextSave = true
        await coordinator.enable(client: client, expectedOwnerID: owner, command: "select", selectedCalendars: [
            .init(id: "personal", name: "Personal", purpose: .reference, timeZone: nil)
        ])
        XCTAssertTrue(coordinator.requiresPermissionReview)
        XCTAssertFalse(coordinator.hasPendingMutation)
        XCTAssertTrue(UserDefaults.standard.bool(forKey: pauseKey))
        XCTAssertEqual(StubURLProtocol.requests.map { $0.0 }, ["GET"], "No configure POST is sent when the reviewed selection cannot be saved")

        await coordinator.refresh(client: client, expectedOwnerID: owner, publishIfEnabled: true)
        let relaunched = PhoneCalendarSharingCoordinator(source: source, recordStore: store)
        await relaunched.refresh(client: client, expectedOwnerID: owner, publishIfEnabled: true)
        XCTAssertTrue(relaunched.requiresPermissionReview, "The defaults fence survives a failed secure write and relaunch")
        XCTAssertEqual(StubURLProtocol.requests.map { $0.0 }, ["GET", "GET", "GET"])
        XCTAssertEqual(source.shareQueryCount, 0, "The prior Work roster is never queried or uploaded after failed review persistence")
    }

    @MainActor
    func testFailedSecureStopSavePausesUploadsAndCanRetryRemoval() async throws {
        let owner = "owner-stop-save-failure"
        let scope = phoneCalendarScope(owner: owner)
        let pauseKey = "assistant.phoneCalendarSharing.permissionPause.\(scope)"
        defer { UserDefaults.standard.removeObject(forKey: pauseKey) }
        let work = SharedPhoneCalendar(id: "work", name: "Work", purpose: .commitments, timeZone: nil)
        let remote = phoneCalendarState(owner: owner, publisher: "publisher-stop-save", generation: 2,
                                        enabled: true, calendars: [work])
        let disabled = phoneCalendarState(owner: owner, publisher: "publisher-stop-save", generation: 3,
                                          enabled: false, calendars: [])
        let store = PhoneCalendarSharingMemoryRecordStore()
        _ = store.save(.init(publisherId: "publisher-stop-save", generation: 2, pendingMutation: nil,
                             pendingRevocation: nil, lastRead: nil, lastState: remote), scope: scope)
        StubURLProtocol.prime([], paths: [
            "/api/mobile/v1/calendars": [
                .success(status: 200, body: try phoneCalendarRead(remote, owner: owner)),
                .success(status: 200, body: try phoneCalendarRead(remote, owner: owner)),
                .success(status: 200, body: try phoneCalendarRead(remote, owner: owner)),
                .success(status: 200, body: try phoneCalendarMutation(disabled))
            ]
        ])
        let source = PhoneCalendarSharingFixtureSource()
        let client = makeClient()
        let coordinator = PhoneCalendarSharingCoordinator(source: source, recordStore: store)
        await coordinator.refresh(client: client, expectedOwnerID: owner, publishIfEnabled: false)

        store.failNextSave = true
        await coordinator.disable(client: client, expectedOwnerID: owner)
        XCTAssertTrue(coordinator.requiresPermissionReview)
        XCTAssertFalse(coordinator.hasPendingRemoval, "An unsaved removal is not described as durably queued")
        XCTAssertTrue(coordinator.canStopSharing, "Stop remains available to retry after the failed local write")
        XCTAssertTrue(UserDefaults.standard.bool(forKey: pauseKey))
        XCTAssertEqual(StubURLProtocol.requests.map { $0.0 }, ["GET"], "No DELETE is sent without saved revocation metadata")

        await coordinator.refresh(client: client, expectedOwnerID: owner, publishIfEnabled: true)
        let relaunched = PhoneCalendarSharingCoordinator(source: source, recordStore: store)
        await relaunched.refresh(client: client, expectedOwnerID: owner, publishIfEnabled: true)
        XCTAssertTrue(relaunched.requiresPermissionReview)
        XCTAssertEqual(source.shareQueryCount, 0, "Neither foreground refresh nor relaunch publishes during the local pause")
        await relaunched.disable(client: client, expectedOwnerID: owner)
        XCTAssertFalse(relaunched.isSharingEnabled)
        XCTAssertFalse(relaunched.hasPendingRemoval)
        XCTAssertEqual(StubURLProtocol.requests.map { $0.0 }, ["GET", "GET", "GET", "DELETE"])
        let deleteBody = try XCTUnwrap(JSONSerialization.jsonObject(with: StubURLProtocol.bodies.last!) as? [String: Any])
        XCTAssertEqual(deleteBody["generation"] as? Int, 2, "Retried Stop uses the latest verified server generation")
        XCTAssertEqual(source.shareQueryCount, 0)
    }

    @MainActor
    func testSamePublisherMutationConflictPausesRosterUntilReviewOrStop() async throws {
        let scenarios: [(Int, Int, Bool, String?)] = [
            (0, 409, false, "winner-mutation"),
            (1, 200, true, "winner-mutation"),
            (2, 200, true, nil),
            (3, 409, false, "winner-mutation")
        ]
        for (index, conflictStatus, conflictOK, winningMutationID) in scenarios {
            let owner = "owner-cas-\(index)"
            let scope = phoneCalendarScope(owner: owner)
            let pauseKey = "assistant.phoneCalendarSharing.permissionPause.\(scope)"
            defer { UserDefaults.standard.removeObject(forKey: pauseKey) }
            let work = SharedPhoneCalendar(id: "work", name: "Work", purpose: .commitments, timeZone: nil)
            let personal = SharedPhoneCalendar(id: "personal", name: "Personal", purpose: .reference, timeZone: nil)
            let remote = phoneCalendarState(owner: owner, publisher: "publisher-cas-\(index)", generation: 2,
                                            enabled: true, calendars: [personal], mutationId: winningMutationID)
            let prior = phoneCalendarState(owner: owner, publisher: "publisher-cas-\(index)", generation: 1,
                                           enabled: true, calendars: [work], mutationId: "initial-mutation")
            let request = PhoneCalendarSharingCommandBody.configure(
                "select", ownerId: owner, publisherId: "publisher-cas-\(index)", expectedGeneration: 1,
                mutationId: "latest-selection-\(index)", calendars: [work]
            )
            let store = PhoneCalendarSharingMemoryRecordStore()
            var local = PhoneCalendarSharingLocalRecord(
                publisherId: "publisher-cas-\(index)", generation: 1,
                pendingMutation: PendingPhoneCalendarMutation(body: request, baselineGeneration: 1),
                pendingRevocation: nil, lastRead: nil, lastState: prior
            )
            local.installationID = PhoneCalendarInstallationIdentity.current
            _ = store.save(local, scope: scope)
            let updated = phoneCalendarState(owner: owner, publisher: "publisher-cas-\(index)", generation: 3,
                                             enabled: true, calendars: [work])
            let disabled = phoneCalendarState(owner: owner, publisher: "publisher-cas-\(index)", generation: 4,
                                              enabled: false, calendars: [])
            var calendarResponses: [StubURLProtocol.Outcome] = [
                .success(status: 200, body: try phoneCalendarRead(remote, owner: owner)),
                .success(status: 200, body: try phoneCalendarRead(remote, owner: owner))
            ]
            let conflict = try phoneCalendarMutation(remote, ok: conflictOK)
            calendarResponses.insert(index == 3 ? .held(status: conflictStatus, body: conflict)
                                                 : .success(status: conflictStatus, body: conflict), at: 1)
            if index == 0 || index == 2 || index == 3 {
                calendarResponses.append(.success(status: 200, body: try phoneCalendarMutation(disabled)))
            } else {
                calendarResponses.append(contentsOf: [
                    .calendarConfigureAcknowledgement(status: 200, body: try phoneCalendarMutation(updated)),
                    .success(status: 200, body: try phoneCalendarMutation(updated)),
                    .success(status: 200, body: try phoneCalendarMutation(disabled))
                ])
            }
            StubURLProtocol.prime([], paths: ["/api/mobile/v1/calendars": calendarResponses])
            let source = PhoneCalendarSharingFixtureSource()
            source.availableCalendars.append(.init(id: "personal", title: "Personal", account: "Personal"))
            let coordinator = PhoneCalendarSharingCoordinator(source: source, recordStore: store)
            let client = makeClient()

            if index == 3 {
                let conflictRefresh = Task {
                    await coordinator.refresh(client: client, expectedOwnerID: owner, publishIfEnabled: true)
                }
                try await waitForHeldCalendarRequest()
                store.failNextSave = true
                StubURLProtocol.releaseHeldResponse(path: "/api/mobile/v1/calendars")
                await conflictRefresh.value
            } else {
                await coordinator.refresh(client: client, expectedOwnerID: owner, publishIfEnabled: true)
            }
            XCTAssertTrue(coordinator.requiresPermissionReview, "A mismatched mutation ID is not an acknowledgment (HTTP \(conflictStatus))")
            XCTAssertFalse(coordinator.hasPendingMutation, "A definite CAS conflict is cleared into review instead of retried forever")
            XCTAssertFalse(coordinator.isSharingEnabled)
            if index == 3 {
                XCTAssertTrue(UserDefaults.standard.bool(forKey: pauseKey),
                              "The defaults fence is saved even if secure record storage fails")
                XCTAssertNotNil(store.load(scope: scope)?.pendingMutation,
                                 "A failed secure write leaves the old durable pending mutation in place")
            } else {
                XCTAssertEqual(store.load(scope: scope)?.uploadsPausedForPermissionReview, true)
            }
            XCTAssertEqual(StubURLProtocol.requests.map { $0.0 }, ["GET", "POST"])
            XCTAssertEqual(source.shareQueryCount, 0, "Conflict handling must not query the winning remote roster")

            let relaunched = PhoneCalendarSharingCoordinator(source: source, recordStore: store)
            await relaunched.refresh(client: client, expectedOwnerID: owner, publishIfEnabled: true)
            XCTAssertTrue(relaunched.requiresPermissionReview, "Review pause survives coordinator relaunch")
            XCTAssertTrue(relaunched.hasPendingMutation == (index == 3),
                          "A stale persisted mutation remains review-fenced when the secure update failed")
            XCTAssertEqual(StubURLProtocol.requests.map { $0.0 }, ["GET", "POST", "GET"])
            XCTAssertEqual(source.shareQueryCount, 0, "Foreground refresh after relaunch cannot upload Personal")

            if index == 0 || index == 2 || index == 3 {
                XCTAssertTrue(relaunched.canStopSharing, "The authoritative same-publisher generation remains stoppable while paused")
                await relaunched.disable(client: client, expectedOwnerID: owner)
                XCTAssertEqual(StubURLProtocol.requests.map { $0.0 }, ["GET", "POST", "GET", "DELETE"])
                XCTAssertFalse(relaunched.isSharingEnabled)
                XCTAssertEqual(source.shareQueryCount, 0)
                let deleteBody = try XCTUnwrap(JSONSerialization.jsonObject(with: StubURLProtocol.bodies.last!) as? [String: Any])
                XCTAssertEqual(deleteBody["generation"] as? Int, 2,
                               "Stop uses the authoritative generation rather than the stale pending baseline")
            } else {
                await relaunched.enable(client: client, expectedOwnerID: owner, command: "select", selectedCalendars: [work])
                XCTAssertFalse(relaunched.requiresPermissionReview, "An explicit new selection clears review pause after matching acknowledgment")
                XCTAssertEqual(source.shareQueryCount, 1)
                XCTAssertEqual(StubURLProtocol.requests.map { $0.0 }, ["GET", "POST", "GET", "POST", "PUT"])
                let put = try XCTUnwrap(StubURLProtocol.bodies.last)
                let body = try XCTUnwrap(JSONSerialization.jsonObject(with: put) as? [String: Any])
                let snapshot = try XCTUnwrap(body["snapshot"] as? [String: Any])
                let calendars = try XCTUnwrap(snapshot["calendars"] as? [[String: Any]])
                XCTAssertEqual(calendars.compactMap { $0["id"] as? String }, ["work"],
                               "Explicit review publishes only the newly confirmed roster")
                await relaunched.disable(client: client, expectedOwnerID: owner)
                XCTAssertEqual(StubURLProtocol.requests.map { $0.0 }.last, "DELETE")
            }
        }
    }

    @MainActor
    func testPreChatWaitsForInFlightSnapshotPutBeforeCalendarRead() async throws {
        let now = Date()
        var ownerCalendar = Calendar(identifier: .gregorian)
        ownerCalendar.timeZone = TimeZone(identifier: "America/Los_Angeles")!
        let today = ownerCalendar.startOfDay(for: now)
        let lower = ownerCalendar.date(byAdding: .day, value: -7, to: today)!
        let upper = ownerCalendar.date(byAdding: .day, value: 46, to: today)!
        let iso = ISO8601DateFormatter()
        iso.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        let roster = [SharedPhoneCalendar(id: "work", name: "Work", purpose: .commitments, timeZone: nil)]
        let fresh = PhoneCalendarSharingState(
            version: 1, ownerId: "owner-1", publisherId: "publisher-1", generation: 1,
            enabled: true, consentVersion: 1, calendars: roster,
            updatedAt: iso.string(from: now), capturedAt: iso.string(from: now), receivedAt: iso.string(from: now),
            timeMin: iso.string(from: lower), timeMax: iso.string(from: upper), complete: true, truncated: false, mutationId: nil
        )
        let store = PhoneCalendarSharingMemoryRecordStore()
        _ = store.save(.init(publisherId: "publisher-1", generation: 1, pendingMutation: nil,
                             pendingRevocation: nil, lastRead: nil, lastState: fresh), scope: phoneCalendarScope())
        StubURLProtocol.prime([], paths: [
            "/api/mobile/v1/calendars": [
                .success(status: 200, body: try phoneCalendarRead(fresh)),
                .success(status: 200, body: try phoneCalendarRead(fresh)),
                .held(status: 200, body: try phoneCalendarMutation(fresh)),
                .success(status: 200, body: try phoneCalendarRead(fresh)),
                .success(status: 200, body: try phoneCalendarMutation(fresh))
            ]
        ])
        let coordinator = PhoneCalendarSharingCoordinator(source: PhoneCalendarSharingFixtureSource(), recordStore: store)
        let client = makeClient()
        await coordinator.refresh(client: client, expectedOwnerID: "owner-1", publishIfEnabled: false)
        let foregroundRefresh = Task {
            await coordinator.refresh(client: client, expectedOwnerID: "owner-1", publishIfEnabled: true)
        }
        try await waitForHeldCalendarRequest()
        XCTAssertEqual(StubURLProtocol.requests.map { $0.0 }, ["GET", "GET", "PUT"])

        var calendarReadStarted = false
        var preChatResult = false
        let completed = expectation(description: "pre-chat refresh completes after PUT")
        Task { @MainActor in
            preChatResult = await coordinator.synchronizeBeforeChat(client: client, expectedOwnerID: "owner-1", timeout: .seconds(3))
            calendarReadStarted = true
            completed.fulfill()
        }
        try await Task.sleep(for: .milliseconds(150))
        XCTAssertFalse(calendarReadStarted, "An in-flight upload must finish before the calendar-question request starts")
        StubURLProtocol.releaseHeldResponse(path: "/api/mobile/v1/calendars")
        await foregroundRefresh.value
        await fulfillment(of: [completed], timeout: 2)
        XCTAssertTrue(preChatResult)
        XCTAssertTrue(calendarReadStarted)
        XCTAssertEqual(StubURLProtocol.requests.map { $0.0 }, ["GET", "GET", "PUT"])

        let idlePreChat = await coordinator.synchronizeBeforeChat(
            client: client, expectedOwnerID: "owner-1", timeout: .seconds(3)
        )
        XCTAssertTrue(idlePreChat)
        XCTAssertEqual(StubURLProtocol.requests.map { $0.0 }, ["GET", "GET", "PUT", "GET", "PUT"],
                       "An idle pre-chat refresh must fetch and upload even when the prior snapshot looked fresh")
    }

    @MainActor
    func testPendingStopIsRetiredAfterAnotherPublisherReplacesOrServerErasesSnapshot() async throws {
        for authoritative in [
            phoneCalendarState(publisher: "replacement-phone", generation: 7, enabled: true),
            phoneCalendarState(publisher: nil, generation: 7, enabled: false)
        ] {
            let store = PhoneCalendarSharingMemoryRecordStore()
            let pending = PendingPhoneCalendarRevocation(
                baseURL: "https://assistant.test", ownerId: "owner-1", ownerEmail: "owner@example.test",
                publisherId: "publisher-1", expectedGeneration: 4, tombstoneGeneration: 5,
                cancelPendingMutationId: nil
            )
            _ = store.save(.init(publisherId: "publisher-1", generation: 4, pendingMutation: nil,
                                 pendingRevocation: pending, lastRead: nil, lastState: nil), scope: phoneCalendarScope())
            StubURLProtocol.prime([], paths: [
                "/api/mobile/v1/calendars": [
                    .success(status: 200, body: try phoneCalendarRead(authoritative)),
                    .success(status: 409, body: try phoneCalendarMutation(authoritative, ok: false))
                ]
            ])
            let coordinator = PhoneCalendarSharingCoordinator(source: PhoneCalendarSharingFixtureSource(), recordStore: store)
            let client = makeClient()
            await coordinator.refresh(client: client, expectedOwnerID: "owner-1", publishIfEnabled: false)
            XCTAssertFalse(coordinator.hasPendingRemoval)
            XCTAssertEqual(coordinator.serverState, authoritative)
            XCTAssertEqual(StubURLProtocol.requests.map { $0.0 }, ["GET", "DELETE"])
            if authoritative.enabled {
                XCTAssertTrue(coordinator.requiresReplace)
                XCTAssertFalse(coordinator.isSharingEnabled, "This iPhone must not claim the replacement publisher is local")
                XCTAssertFalse(coordinator.canStopSharing, "A stale publisher must not expose a Stop action for another phone")
                XCTAssertTrue(coordinator.statusMessage?.contains("another iPhone") == true)
            } else {
                XCTAssertFalse(coordinator.isSharingEnabled)
                XCTAssertFalse(coordinator.requiresPermissionReview,
                               "A verified server tombstone clears the pause once its local state is saved")
                XCTAssertTrue(coordinator.statusMessage?.contains("already removed") == true)
            }
            if authoritative.enabled {
                await coordinator.disable(client: client, expectedOwnerID: "owner-1")
                XCTAssertEqual(StubURLProtocol.requests.map { $0.0 }, ["GET", "DELETE"],
                               "Stop cannot send a stale DELETE against the replacement publisher")
            }
        }
    }

    @MainActor
    func testSnapshotPreservesUnknownAllDayZoneAndTimedDSTInstant() async throws {
        let source = PhoneCalendarSharingFixtureSource()
        var deviceCalendar = Calendar(identifier: .gregorian)
        deviceCalendar.timeZone = TimeZone(identifier: "America/Los_Angeles")!
        let allDayStart = deviceCalendar.date(from: DateComponents(year: 2026, month: 10, day: 22))!
        let dstInstant = ISO8601DateFormatter().date(from: "2026-11-01T08:30:00Z")!
        let fixedNow = ISO8601DateFormatter().date(from: "2026-10-22T12:00:00Z")!
        source.sharedEvents = [
            .init(eventId: "all-day", calendarId: "work", providerExternalIdentifier: nil,
                  status: "confirmed", calendarTimeZone: nil, ownerParticipant: nil,
                  originalStartTime: nil, summary: "Floating all-day event", location: "",
                  start: allDayStart, end: allDayStart.addingTimeInterval(86_400), allDay: true, blocksTime: true),
            .init(eventId: "dst", calendarId: "work", providerExternalIdentifier: "opaque-dst-id",
                  status: "confirmed", calendarTimeZone: "America/Los_Angeles", ownerParticipant: nil,
                  originalStartTime: dstInstant, summary: "DST event", location: "",
                  start: dstInstant, end: dstInstant.addingTimeInterval(3_600), allDay: false, blocksTime: true),
            .init(eventId: "unicode", calendarId: "work", providerExternalIdentifier: nil,
                  status: "confirmed", calendarTimeZone: "America/Los_Angeles", ownerParticipant: nil,
                  originalStartTime: nil, summary: String(repeating: "😀", count: 300), location: String(repeating: "📍", count: 1_200),
                  start: dstInstant, end: dstInstant.addingTimeInterval(1_800), allDay: false, blocksTime: true)
        ]
        let roster = [SharedPhoneCalendar(id: "work", name: String(repeating: "😀", count: 350), purpose: .commitments, timeZone: nil)]
        let enabled = phoneCalendarState(generation: 1, enabled: true, calendars: roster)
        let store = PhoneCalendarSharingMemoryRecordStore()
        _ = store.save(.init(publisherId: "publisher-1", generation: 0, pendingMutation: nil,
                         pendingRevocation: nil, lastRead: nil, lastState: nil), scope: phoneCalendarScope())
        StubURLProtocol.prime([], paths: [
            "/api/mobile/v1/calendars": [
                .success(status: 200, body: try phoneCalendarRead(nil, timeZone: "Pacific/Honolulu")),
                .calendarConfigureAcknowledgement(status: 200, body: try phoneCalendarMutation(enabled)),
                .success(status: 200, body: try phoneCalendarMutation(enabled))
            ]
        ])
        let coordinator = PhoneCalendarSharingCoordinator(
            source: source, recordStore: store, deviceTimeZone: TimeZone(identifier: "America/Los_Angeles")!,
            now: { fixedNow }
        )
        let client = makeClient()
        await coordinator.refresh(client: client, expectedOwnerID: "owner-1", publishIfEnabled: false)
        await coordinator.enable(client: client, expectedOwnerID: "owner-1", selectedCalendars: roster)

        let queriedInterval = try XCTUnwrap(source.shareIntervals.last)
        XCTAssertLessThanOrEqual(queriedInterval.start, allDayStart)
        XCTAssertGreaterThan(queriedInterval.end, dstInstant)

        let put = try XCTUnwrap(StubURLProtocol.requests.first { $0.0 == "PUT" })
        let post = try XCTUnwrap(StubURLProtocol.requests.first { $0.0 == "POST" })
        let postBody = try XCTUnwrap(JSONSerialization.jsonObject(with: post.3) as? [String: Any])
        let postCalendars = try XCTUnwrap(postBody["calendars"] as? [[String: Any]])
        let postedName = try XCTUnwrap(postCalendars.first?["name"] as? String)
        XCTAssertLessThanOrEqual(postedName.utf16.count, 300)
        XCTAssertFalse(postedName.contains("�"), "Truncation keeps complete Unicode scalars")
        let body = try XCTUnwrap(JSONSerialization.jsonObject(with: put.3) as? [String: Any])
        let snapshot = try XCTUnwrap(body["snapshot"] as? [String: Any])
        let events = try XCTUnwrap(snapshot["events"] as? [[String: Any]])
        XCTAssertEqual(snapshot["complete"] as? Bool, false, "Unknown source-zone membership cannot be labeled complete")
        let availability = try XCTUnwrap(snapshot["sourceAvailability"] as? [[String: Any]])
        XCTAssertEqual(availability.first?["complete"] as? Bool, false)
        XCTAssertNotNil(availability.first?["reason"] as? String)
        let allDay = try XCTUnwrap(events.first { $0["eventId"] as? String == "all-day" })
        XCTAssertEqual(allDay["start"] as? String, "2026-10-22", "The source civil date is not reformatted in the owner's Honolulu zone")
        XCTAssertTrue(allDay["calendarTimeZone"] == nil || allDay["calendarTimeZone"] is NSNull,
                      "Unknown EventKit source zones remain unknown")
        let dst = try XCTUnwrap(events.first { $0["eventId"] as? String == "dst" })
        XCTAssertEqual(dst["start"] as? String, "2026-11-01T08:30:00.000Z")
        let unicode = try XCTUnwrap(events.first { $0["eventId"] as? String == "unicode" })
        XCTAssertLessThanOrEqual((unicode["summary"] as? String ?? "").utf16.count, 500)
        XCTAssertLessThanOrEqual((unicode["location"] as? String ?? "").utf16.count, 2_000)
        XCTAssertFalse((unicode["summary"] as? String ?? "").contains("�"))
        XCTAssertEqual(dst["calendarTimeZone"] as? String, "America/Los_Angeles")
    }
}

extension APIClientRetryTests {
    func testPhoneCalendarEventDebounceRevisionRejectsCancelledTaskAfterRebind() {
        var revision = PhoneCalendarEventRefreshRevision()
        let oldBindingTask = revision.advance()
        XCTAssertTrue(revision.owns(oldBindingTask))
        _ = revision.advance() // account/server rebind cancels the old debounce owner
        let newDebounceTask = revision.advance()
        XCTAssertFalse(revision.owns(oldBindingTask), "An old task completing after a rebind cannot clear a newer task handle")
        XCTAssertTrue(revision.owns(newDebounceTask))
    }

    func testWorkspaceSectionRequestUsesBoundedExplicitCursorQuery() async throws {
        StubURLProtocol.prime([
            .success(status: 200, body: Data(#"{"section":"chats","items":[],"pagination":{"version":1,"consistency":"live-keyset","pageSize":50,"hasMore":false,"complete":true,"nextCursor":null},"availability":{"status":"available","version":1}}"#.utf8))
        ])

        let _: WorkspaceSectionPage<WorkspaceChat> = try await makeClient().workspacePage(
            section: .chats, cursor: "opaque/+cursor", archived: true
        )

        let url = try XCTUnwrap(StubURLProtocol.urls.first)
        XCTAssertEqual(url.path, "/api/mobile/v1/workspace/sections/chats")
        let query = Dictionary(uniqueKeysWithValues: try XCTUnwrap(URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems).map { ($0.name, $0.value ?? "") })
        XCTAssertEqual(query["cursor"], "opaque/+cursor")
        XCTAssertEqual(query["archived"], "true")
        XCTAssertEqual(query["limit"], "50")
    }

    func testDocumentsAndPeoplePagesUseExplicitBoundedCursorQueries() async throws {
        StubURLProtocol.prime([
            .success(status: 200, body: Data(#"{"documents":[],"stats":{"total":120,"ready":100,"pending":2,"chunks":400},"primaryConversationId":"primary","hasMore":false,"pagination":{"version":1,"consistency":"live-keyset","pageSize":50,"hasMore":false,"complete":true,"nextCursor":null}}"#.utf8)),
            .success(status: 200, body: Data(#"{"generatedAt":"2026-10-07T00:00:00.000Z","people":[],"pagination":{"version":1,"consistency":"live-keyset","pageSize":50,"hasMore":false,"complete":true,"nextCursor":null}}"#.utf8)),
        ])

        let documents = try await makeClient().documentsPage(cursor: "documents-cursor")
        let people = try await makeClient().peoplePage(cursor: "people-cursor")
        XCTAssertEqual(documents.stats.total, 120)
        XCTAssertEqual(people.generatedAt, "2026-10-07T00:00:00.000Z")

        XCTAssertEqual(StubURLProtocol.urls.map(\.path), ["/api/mobile/v1/documents", "/api/mobile/v1/people"])
        let queries = try StubURLProtocol.urls.map { url -> [String: String] in
            Dictionary(uniqueKeysWithValues: try XCTUnwrap(URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems).map { ($0.name, $0.value ?? "") })
        }
        XCTAssertEqual(queries[0]["cursor"], "documents-cursor")
        XCTAssertEqual(queries[0]["limit"], "50")
        XCTAssertEqual(queries[1]["cursor"], "people-cursor")
        XCTAssertEqual(queries[1]["limit"], "50")
    }

    func testRecallSourceMutationUsesExactRevisionFence() async throws {
        let sourceKey = String(repeating: "a", count: 64)
        let revision = String(repeating: "b", count: 64)
        StubURLProtocol.prime([
            .success(status: 200, body: Data(#"{"ok":true,"version":3}"#.utf8))
        ])

        try await makeClient().setRecallSourceSuppressed(
            surfaceKey: sourceKey,
            sourceRevision: revision,
            suppressed: true
        )

        XCTAssertEqual(StubURLProtocol.attempts, ["PATCH"])
        XCTAssertEqual(StubURLProtocol.urls.first?.path, "/api/mobile/v1/recall/sources/\(sourceKey)")
        let body = try XCTUnwrap(StubURLProtocol.bodies.first)
        let object = try XCTUnwrap(JSONSerialization.jsonObject(with: body) as? [String: Any])
        XCTAssertEqual(object["suppressed"] as? Bool, true)
        XCTAssertEqual(object["expectedSourceRevision"] as? String, revision)
    }

    func testRecallSourceReadUsesExactDisplayedRevision() async throws {
        let sourceKey = String(repeating: "c", count: 64)
        let revision = String(repeating: "d", count: 64)
        StubURLProtocol.prime([
            .success(status: 200, body: Data(#"{"suppressed":true}"#.utf8))
        ])

        let suppressed = try await makeClient().recallSourceSuppressed(
            surfaceKey: sourceKey,
            sourceRevision: revision
        )

        XCTAssertTrue(suppressed)
        XCTAssertEqual(StubURLProtocol.attempts, ["GET"])
        let url = try XCTUnwrap(StubURLProtocol.urls.first)
        XCTAssertEqual(url.path, "/api/mobile/v1/recall/sources/\(sourceKey)")
        XCTAssertEqual(URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems, [
            URLQueryItem(name: "sourceRevision", value: revision),
        ])
    }

    @MainActor
    func testSelectedItemNamesEveryNeighbourOnScreen() throws {
        let view = RelationshipGraphCanvasView(frame: CGRect(x: 0, y: 0, width: 393, height: 700))
        let graph = RelationshipGraphFixture.snapshot()
        view.configure(snapshot: graph, selectedID: "node-0", dark: false, reduceMotion: true)
        view.layoutIfNeeded()
        _ = UIGraphicsImageRenderer(bounds: view.bounds).image { _ in
            view.drawHierarchy(in: view.bounds, afterScreenUpdates: true)
        }
        let placed = Dictionary(uniqueKeysWithValues: zip(view.layout.ids, view.layout.positions))
        let onScreen = graph.neighborhood(of: "node-0").filter { id in
            placed[id].map { view.bounds.insetBy(dx: 2, dy: 2).contains(view.viewport.screen($0, size: view.bounds.size)) } ?? false
        }
        XCTAssertFalse(onScreen.isEmpty)
        XCTAssertTrue(onScreen.isSubset(of: view.namedNodeIDs), "Every neighbour of the selection is named, however crowded")
    }

    func testNamesFadeInWithZoomHubsFirst() {
        let leaf = 1, hub = 40
        XCTAssertEqual(RelationshipGraphCanvasView.labelOpacity(scale: 0.3, degree: leaf), 0)
        XCTAssertGreaterThan(RelationshipGraphCanvasView.labelOpacity(scale: 0.3, degree: hub), 0,
                             "A hub is named from further out than a leaf")
        XCTAssertEqual(RelationshipGraphCanvasView.labelOpacity(scale: 1.2, degree: leaf), 1)
        let halfway = RelationshipGraphCanvasView.labelOpacity(scale: 0.55, degree: leaf)
        XCTAssertGreaterThan(halfway, 0); XCTAssertLessThan(halfway, 1, "Names fade rather than pop")
        XCTAssertGreaterThan(RelationshipGraphCanvasView.worldRadius(degree: hub), RelationshipGraphCanvasView.worldRadius(degree: leaf))
    }

    @MainActor
    func testOverviewNamesItsBiggestHubRatherThanNothing() async throws {
        // A real graph never fits above the zoom the old label gate required,
        // so it arrived as two hundred anonymous dots with nowhere to start.
        let view = RelationshipGraphCanvasView(frame: CGRect(x: 0, y: 0, width: 393, height: 470))
        let graph = RelationshipGraphFixture.snapshot(count: 200)
        view.configure(snapshot: graph, selectedID: nil, dark: false, reduceMotion: true)
        try await waitForGraphPreparation(view)
        view.layoutIfNeeded()
        XCTAssertEqual(Set(view.layout.ids), Set(graph.nodes.map(\.id)))
        XCTAssertTrue(view.layout.positions.allSatisfy {
            view.bounds.insetBy(dx: 1, dy: 1).contains(view.viewport.screen($0, size: view.bounds.size))
        }, "Every prepared node must fit the overview's current viewport")
        _ = UIGraphicsImageRenderer(bounds: view.bounds).image { _ in
            view.drawHierarchy(in: view.bounds, afterScreenUpdates: true)
        }
        let named = view.namedNodeIDs
        XCTAssertFalse(named.isEmpty, "An overview that names nothing gives the owner nowhere to start")
        // node-0 and node-2 carry the fixture's edges, so they are its hubs;
        // the centre of a star is exactly the dot every side of which is
        // contested, and exactly the one worth naming.
        XCTAssertTrue(named.contains("node-0"), "The biggest hub is named even where the canvas is busiest")
        XCTAssertLessThanOrEqual(named.count, 20, "Names stay rationed rather than covering the map")
        XCTAssertTrue(named.isSubset(of: Set(graph.nodes.map(\.id))))
    }
}

extension APIClientRetryTests {
    @MainActor
    private func waitForGraphPreparation(_ view: RelationshipGraphCanvasView) async throws {
        let deadline = Date().addingTimeInterval(10)
        while view.isPreparingLayout && Date() < deadline {
            try await Task.sleep(for: .milliseconds(5))
        }
        XCTAssertFalse(view.isPreparingLayout, "Graph preparation must finish or cancel")
    }

    @MainActor
    func testGraphStartupReturnsItsSeedBeforePreparingForces() async throws {
        let graph = RelationshipGraphFixture.snapshot()
        var seed = RelationshipGraphLayout()
        seed.update(nodes: graph.nodes, links: graph.links)
        let view = RelationshipGraphCanvasView(frame: CGRect(x: 0, y: 0, width: 390, height: 640))
        view.configure(snapshot: graph, selectedID: nil, dark: false, reduceMotion: true)
        XCTAssertEqual(view.layout.positions, seed.positions, "configure must not run the 400-step batch on the UI thread")
        XCTAssertTrue(view.isPreparingLayout)
        try await waitForGraphPreparation(view)
        seed.settle()
        XCTAssertEqual(view.layout.positions, seed.positions)
        XCTAssertTrue(view.layout.isSettled, "Reduce Motion publishes one still layout")
    }

    @MainActor
    func testGraphPreparationRejectsAnOlderSnapshotAndKeepsCurrentDisplaySettings() async throws {
        let view = RelationshipGraphCanvasView(frame: CGRect(x: 0, y: 0, width: 390, height: 640))
        view.configure(snapshot: RelationshipGraphFixture.snapshot(count: 60), selectedID: nil, dark: false, reduceMotion: true)
        let graph = RelationshipGraphFixture.snapshot(count: 18)
        view.configure(snapshot: graph, selectedID: nil, dark: false, reduceMotion: true)
        var settings = GraphSettings()
        settings.arrows = false
        settings.textFade = 1
        view.settings = settings
        var expected = RelationshipGraphLayout()
        // Updates preserve positions; a stale result must not reintroduce the
        // removed nodes, even when both preparations finish close together.
        expected = view.layout
        expected.settle()
        try await waitForGraphPreparation(view)
        XCTAssertEqual(view.layout.ids, graph.nodes.map(\.id).sorted())
        XCTAssertEqual(view.layout.positions, expected.positions)
        XCTAssertEqual(view.layout.settings, settings, "A worker cannot revert current display-only settings")
    }

    @MainActor
    func testGraphTouchNavigationCancelsLateWarmupAndPreservesTheFingerViewport() async throws {
        let view = RelationshipGraphCanvasView(frame: CGRect(x: 0, y: 0, width: 390, height: 640))
        view.configure(snapshot: RelationshipGraphFixture.snapshot(count: 60), selectedID: nil, dark: false, reduceMotion: false)
        let positions = view.layout.positions
        view.beginDrag(at: CGPoint(x: 20, y: 50))
        view.drag(to: CGPoint(x: 80, y: 75))
        let viewport = view.viewport
        XCTAssertFalse(view.isPreparingLayout, "The finger owns normal-motion layout once navigation starts")
        try await Task.sleep(for: .milliseconds(30))
        XCTAssertEqual(view.layout.positions, positions)
        XCTAssertEqual(view.viewport, viewport)
        view.endDrag(cancelled: true)
    }

    @MainActor
    func testGraphForceChangeInvalidatesPreparationAndUsesLatestTuning() async throws {
        let view = RelationshipGraphCanvasView(frame: CGRect(x: 0, y: 0, width: 390, height: 640))
        view.configure(snapshot: RelationshipGraphFixture.snapshot(), selectedID: nil, dark: false, reduceMotion: true)
        var settings = GraphSettings()
        settings.nodeSize = 1.5
        settings.repelForce = 0.7
        view.settings = settings
        var expected = view.layout
        expected.settle()
        try await waitForGraphPreparation(view)
        XCTAssertEqual(view.layout.positions, expected.positions)
        XCTAssertEqual(view.layout.radii, expected.radii)
        XCTAssertEqual(view.layout.settings, settings)
    }

    @MainActor
    func testReducedMotionPreparationWaitsForNavigationToRelease() async throws {
        let view = RelationshipGraphCanvasView(frame: CGRect(x: 0, y: 0, width: 390, height: 640))
        var graph = RelationshipGraphFixture.snapshot()
        view.configure(snapshot: graph, selectedID: nil, dark: false, reduceMotion: true)
        try await waitForGraphPreparation(view)
        view.beginDrag(at: CGPoint(x: 20, y: 50))
        view.drag(to: CGPoint(x: 80, y: 75))
        graph.edges.append(RelationshipGraphFixture.edge("during-pan", from: "node-7", to: "node-15"))
        view.configure(snapshot: graph, selectedID: nil, dark: false, reduceMotion: true)
        let positions = view.layout.positions
        let viewport = view.viewport
        try await Task.sleep(for: .milliseconds(30))
        XCTAssertEqual(view.layout.positions, positions, "A topology refresh cannot move the map under a finger")
        XCTAssertEqual(view.viewport, viewport)
        view.endDrag(cancelled: false)
        try await waitForGraphPreparation(view)
        XCTAssertTrue(view.layout.isSettled)
        XCTAssertEqual(view.viewport, viewport, "Still replacement after release preserves the owner's camera")
    }

    @MainActor
    func testGraphRemovalCancelsPreparationWithoutPublishing() async throws {
        let view = RelationshipGraphCanvasView(frame: CGRect(x: 0, y: 0, width: 390, height: 640))
        view.configure(snapshot: RelationshipGraphFixture.snapshot(count: 60), selectedID: nil, dark: false, reduceMotion: true)
        let positions = view.layout.positions
        view.stopPreparingLayout()
        try await Task.sleep(for: .milliseconds(30))
        XCTAssertFalse(view.isPreparingLayout)
        XCTAssertEqual(view.layout.positions, positions, "A removed canvas must not receive a stale completion")
    }
}

// Notification routing is separate from graph and transcript presentation.
extension APIClientRetryTests {
    private var notificationOwner: String { "notification-owner" }
    private var notificationPrimaryID: String { "00000000-0000-4000-8000-000000000001" }
    private var notificationSideID: String { "00000000-0000-4000-8000-000000000002" }
    private var notificationOtherID: String { "00000000-0000-4000-8000-000000000003" }

    private func notificationConversation(
        _ id: String, ownerTimeZone: String = "UTC", messages: [ChatMessage]? = nil
    ) -> ConversationView {
        ConversationView(conversation: .init(id: id, title: "Notification destination", modelOverride: nil,
            archivedAt: nil, isPrimary: id == notificationPrimaryID), agentName: "Ada", agentTimezone: ownerTimeZone,
            messages: messages ?? [.init(id: "message-\(id)", role: .assistant, parts: [.init(type: "text", text: "Update for \(id)")])],
            models: [], goalTitle: nil, canArchive: id != notificationPrimaryID, cursor: nil, asyncTurn: nil)
    }

    private func notificationBootstrap(owner: String = "notification-owner", ownerTimeZone: String = "UTC") throws -> Data {
        try JSONEncoder().encode(BootstrapResponse(generatedAt: "2026-10-03T00:00:00Z",
            identity: .init(id: owner, name: "Ada", avatarUrl: nil),
            shell: .init(dashboard: .init(pendingApprovals: 0, needsAttention: 0, presence: .idle),
                memoryHealth: .init(totalUsable: 0, notYetOrganized: 0, awaitingReview: 0, ownerConfirmed: 0, lastOrganizedAt: nil)),
            conversation: notificationConversation(notificationPrimaryID, ownerTimeZone: ownerTimeZone)))
    }

    private func notificationDestination(conversation: String? = nil, owner: String? = nil) throws -> AssistantNotificationDestination {
        var info: [AnyHashable: Any] = ["route": "chat"]
        if let conversation { info["conversationId"] = conversation }
        if let owner { info["agentId"] = owner }
        return try XCTUnwrap(AssistantNotificationDestination(userInfo: info))
    }

    @MainActor
    private func notificationModel(
        enqueueAutomaticSpeech: ((ChatMessage) -> Void)? = nil,
        scheduleLocalNotification: LocalNotificationScheduler? = nil,
        isolatedDefaults: UserDefaults? = nil,
        cardFormMobileSessionFactory: @escaping CardFormMobileSessionFactory = { server, owner in
            try CardFormMobileSession(serverIdentity: server, ownerId: owner)
        },
        systemSurfaces suppliedSystemSurfaces: RecordingAppSystemSurfaces? = nil,
        apiClient suppliedClient: APIClient? = nil,
        memoryCorrections: NativeMemoryCorrectionConsumer? = nil,
        editRecoveryRoot: URL? = nil,
        ownerTimeZone: String = "UTC"
    ) async throws -> AppModel {
        let systemSurfaces = suppliedSystemSurfaces ?? RecordingAppSystemSurfaces()
        let notificationScheduler: LocalNotificationScheduler = scheduleLocalNotification
            ?? { _, _, _, _, _, _ in false }
        let client = suppliedClient ?? makeClient()
        let model: AppModel
        if let isolatedDefaults, let enqueueAutomaticSpeech {
            model = AppModel(
                apiClient: client, defaults: isolatedDefaults, storeConnectionToken: { _ in },
                enqueueAutomaticSpeech: enqueueAutomaticSpeech,
                scheduleLocalNotification: notificationScheduler,
                systemSurfaces: systemSurfaces,
                memoryCorrections: memoryCorrections,
                cardFormMobileSessionFactory: cardFormMobileSessionFactory
            )
        } else if let isolatedDefaults {
            model = AppModel(
                apiClient: client, defaults: isolatedDefaults, storeConnectionToken: { _ in },
                scheduleLocalNotification: notificationScheduler,
                systemSurfaces: systemSurfaces,
                memoryCorrections: memoryCorrections,
                cardFormMobileSessionFactory: cardFormMobileSessionFactory
            )
        } else if let enqueueAutomaticSpeech {
            model = AppModel(
                apiClient: client,
                enqueueAutomaticSpeech: enqueueAutomaticSpeech,
                scheduleLocalNotification: notificationScheduler,
                systemSurfaces: systemSurfaces,
                memoryCorrections: memoryCorrections,
                cardFormMobileSessionFactory: cardFormMobileSessionFactory
            )
        } else {
            model = AppModel(apiClient: client, scheduleLocalNotification: notificationScheduler,
                             systemSurfaces: systemSurfaces, memoryCorrections: memoryCorrections,
                             cardFormMobileSessionFactory: cardFormMobileSessionFactory)
        }
        if let editRecoveryRoot {
            let vault = MemoryDraftKeyVaultFixture()
            model.edits.recoveryJournalFactory = { scope in
                MobileEditRecoveryJournal(scope: scope, keyVault: vault, applicationSupportRoot: editRecoveryRoot)
            }
        }
        model.scenePhaseDidChange(.background)
        StubURLProtocol.primeBootstrap(try notificationBootstrap(ownerTimeZone: ownerTimeZone))
        await model.refreshAll(reportFailure: false)
        _ = try XCTUnwrap(model.bootstrap, "Notification fixture bootstrap did not become ready")
        return model
    }

    @MainActor
    func testAppModelNotificationHandlerRegistrarInjectsOwnerGuardedHandlersOnce() async throws {
        let suite = "assistant.notification-handler-registrar.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }

        var registrationCount = 0
        var capturedHandlers: AppNotificationHandlers?
        let model = AppModel(
            apiClient: makeClient(),
            defaults: defaults,
            storeConnectionToken: { _ in },
            registerNotificationHandlers: { handlers in
                registrationCount += 1
                capturedHandlers = handlers
            }
        )

        XCTAssertEqual(registrationCount, 1)
        XCTAssertNil(model.bootstrap, "The isolated model starts without a resolved owner")
        let handlers = try XCTUnwrap(capturedHandlers)
        let accepted = await handlers.approvalDecision(
            "synthetic-approval", "approve", "synthetic-owner"
        )
        XCTAssertFalse(accepted, "A notification for an unresolved owner must not reach approval mutation")

        do {
            try await handlers.deviceToken("synthetic-token", "synthetic-scope")
            XCTFail("An unresolved registration scope must reject the device token")
        } catch APIError.invalidResponse {
            // The injected production closure retains its scope guard.
        }
        XCTAssertTrue(StubURLProtocol.attempts.isEmpty, "Neither rejected handler may issue a request")
    }

    @MainActor
    func testDefaultSavedNoteEditorUsesTheExistingUpdateRoute() async throws {
        let id = "123e4567-e89b-42d3-a456-426614174101"
        let recoveryRoot = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: recoveryRoot) }
        let model = try await notificationModel(editRecoveryRoot: recoveryRoot)
        XCTAssertFalse(model.nativeMemoryCorrectionEnabled)
        StubURLProtocol.prime([], paths: [
            "/api/mobile/v1/memory/\(id)": [.success(status: 422, body: Data(#"{"error":"fixture"}"#.utf8))],
        ])
        await model.openNativeMemoryCorrection(memoryID: id)
        XCTAssertNil(model.memoryCorrections.presentation)
        let queued = await model.correctMemory(id: id, content: "Updated synthetic note")
        XCTAssertTrue(queued)
        await model.edits.settle()
        let patches = zip(StubURLProtocol.attempts, StubURLProtocol.urls).filter { $0.0 == "PATCH" }
        XCTAssertEqual(patches.map { $0.1.path }, ["/api/mobile/v1/memory/\(id)"])
    }

    @MainActor
    func testNativePendingCorrectionInterlocksSameTargetLegacyWritesAndOutboxRetryOnly() async throws {
        let memoryA = "123e4567-e89b-42d3-a456-426614174101"
        let memoryB = "123e4567-e89b-42d3-a456-426614174102"
        let recoveryRoot = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: recoveryRoot) }
        let storage = NativeCorrectionStorageFixture(records: [nativeCorrectionRecoveryRecord(memoryID: memoryA)])
        let model = try await notificationModel(memoryCorrections: NativeMemoryCorrectionConsumer(storage: storage),
                                                editRecoveryRoot: recoveryRoot)

        model.edits.submit(title: "Interrupted correction A", draft: "A pending draft",
                           resources: [.memory, .memoryTarget(memoryA)], patch: { _ in }) {
            throw APIError.transport(URLError(.networkConnectionLost))
        }
        model.edits.submit(title: "Interrupted correction B", draft: "B pending draft",
                           resources: [.memory, .memoryTarget(memoryB)], patch: { _ in }) {
            throw APIError.transport(URLError(.networkConnectionLost))
        }
        await model.edits.settle()
        let failureA = try XCTUnwrap(model.edits.failures.first(where: { $0.title == "Interrupted correction A" }))
        let failureB = try XCTUnwrap(model.edits.failures.first(where: { $0.title == "Interrupted correction B" }))
        XCTAssertTrue(model.edits.canRetry(failureA.id))
        XCTAssertTrue(model.edits.canRetry(failureB.id))

        await model.openNativeMemoryCorrection(memoryID: memoryA)
        XCTAssertEqual(model.memoryCorrections.presentation?.phase, .unknown)
        let sameTargetCorrection = await model.correctMemory(id: memoryA, content: "Another A correction")
        let sameTargetAction = await model.updateMemory(id: memoryA, action: "forget")
        XCTAssertFalse(sameTargetCorrection)
        XCTAssertFalse(sameTargetAction)
        XCTAssertFalse(model.edits.canRetry(failureA.id), "The encrypted pending correction fences the same-target outbox retry.")
        XCTAssertTrue(model.edits.canRetry(failureB.id), "A different target remains retryable.")

        StubURLProtocol.prime([], paths: [
            "/api/mobile/v1/memory/\(memoryB)": [.success(status: 422, body: Data(#"{"error":"fixture"}"#.utf8))],
        ])
        let unrelatedCorrection = await model.correctMemory(id: memoryB, content: "Unrelated B correction")
        XCTAssertTrue(unrelatedCorrection)
        await model.edits.settle()
        let sent = Array(zip(StubURLProtocol.attempts, StubURLProtocol.urls.map(\.path)))
        XCTAssertFalse(sent.contains { $0.0 == "PATCH" && $0.1 == "/api/mobile/v1/memory/\(memoryA)" })
        XCTAssertTrue(sent.contains { $0.0 == "PATCH" && $0.1 == "/api/mobile/v1/memory/\(memoryB)" })
        let queried = await storage.queriedMemoryIDs
        XCTAssertTrue(queried.contains(memoryB), "The native pending lookup is scoped to the requested note.")
    }

    @MainActor
    func testGenericSameTargetWriteBlocksNativeAuthorizationBeforeGrantRequest() async throws {
        let memoryA = "123e4567-e89b-42d3-a456-426614174103"
        let memoryB = "123e4567-e89b-42d3-a456-426614174104"
        let client = makeClient()
        let recoveryRoot = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: recoveryRoot) }
        let storage = NativeCorrectionStorageFixture()
        let model = try await notificationModel(apiClient: client,
            memoryCorrections: NativeMemoryCorrectionConsumer(storage: storage), editRecoveryRoot: recoveryRoot)
        let hash = String(repeating: "a", count: 64)
        let revision = String(repeating: "b", count: 64)
        let patchA = "/api/mobile/v1/memory/\(memoryA)"
        let snapshotA = "/api/mobile/v1/memory/\(memoryA)/snapshot"
        defer { StubURLProtocol.releaseHeldResponse(path: patchA) }
        StubURLProtocol.prime([], paths: [
            patchA: [.held(status: 503, body: Data(#"{"error":"unknown"}"#.utf8))],
            snapshotA: [.success(status: 200, body: nativeCorrectionSnapshot(memoryID: memoryA, hash: hash, revision: revision))],
            "/api/mobile/v1/memory/\(memoryB)": [.success(status: 422, body: Data(#"{"error":"fixture"}"#.utf8))],
        ])

        model.edits.submit(title: "Existing generic write", draft: "Legacy wording",
                           resources: [.memory, .memoryTarget(memoryA)], patch: { _ in }) {
            try await client.updateMemory(id: memoryA, content: "Legacy wording")
        }
        let deadline = ContinuousClock.now.advanced(by: .seconds(2))
        while !StubURLProtocol.isHoldingResponse(path: patchA), ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(10))
        }
        XCTAssertTrue(StubURLProtocol.isHoldingResponse(path: patchA))
        await model.openNativeMemoryCorrection(memoryID: memoryA)
        XCTAssertEqual(StubURLProtocol.urls.filter { $0.path == snapshotA }.count, 1)
        XCTAssertEqual(StubURLProtocol.urls.filter { $0.path == "/api/mobile/v1/memory/\(memoryA)/correction/authorize" }.count, 0)

        var presentation = try XCTUnwrap(model.memoryCorrections.presentation)
        guard let intent = presentation.requestSave() else {
            return XCTFail("The verified snapshot should permit the user to request a correction")
        }
        model.memoryCorrections.updatePresentation(presentation)
        await model.memoryCorrections.handle(intent)
        XCTAssertEqual(model.memoryCorrections.presentation?.phase, .unavailable)
        XCTAssertEqual(StubURLProtocol.urls.filter { $0.path == "/api/mobile/v1/memory/\(memoryA)/correction/authorize" }.count, 0,
                       "A known unresolved same-target generic write blocks before requesting server authority.")

        let unrelatedCorrection = await model.correctMemory(id: memoryB, content: "Unrelated B correction")
        XCTAssertTrue(unrelatedCorrection)
        let queried = await storage.queriedMemoryIDs
        XCTAssertTrue(queried.contains(memoryB), "The unrelated target is checked independently for a pending native operation.")

        StubURLProtocol.releaseHeldResponse(path: patchA)
        await model.edits.settle()
        let sent = Array(zip(StubURLProtocol.attempts, StubURLProtocol.urls.map(\.path)))
        XCTAssertFalse(sent.contains { $0.0 == "POST" && $0.1 == "/api/mobile/v1/memory/\(memoryA)/correction/authorize" })
        XCTAssertTrue(sent.contains { $0.0 == "PATCH" && $0.1 == "/api/mobile/v1/memory/\(memoryB)" })
    }

    private func nativeCorrectionRecoveryRecord(memoryID: String, draft: String = "Reviewed corrected wording") -> NativeMemoryCorrectionRecoveryRecord {
        let operationID = "123e4567-e89b-42d3-a456-426614174105"
        let hash = String(repeating: "a", count: 64)
        let revision = String(repeating: "b", count: 64)
        return NativeMemoryCorrectionRecoveryRecord(
            serverIdentity: "https://assistant.test",
            target: .init(ownerID: notificationOwner, serverID: "https://assistant.test", memoryID: memoryID, sourceIdentity: nil),
            operation: .init(operationID: operationID, expectedRevision: revision, expectedStoredContentHash: hash),
            snapshot: .init(revision: revision, storedContentHash: hash, content: "Original saved note",
                            sourceLabel: "Saved note", ownerCorrected: true, readOnlyReason: nil),
            draft: draft,
            authorizationHandle: ownerMemoryCorrectionHandle(memoryID: memoryID, operationID: operationID,
                                                              hash: hash, revision: revision, content: draft),
            authorizationExpiresAt: "2026-11-03T00:00:00.000Z"
        )
    }

    private func nativeCorrectionSnapshot(memoryID: String, hash: String, revision: String) -> Data {
        try! JSONSerialization.data(withJSONObject: [
            "memoryId": memoryID, "content": "Original saved note", "contentHash": hash,
            "revision": revision, "sourceLabel": "Saved note", "eligible": true,
            "readOnlyReason": NSNull(), "ownerCorrected": true,
        ])
    }

    @MainActor
    func testBudgetNoticeLinkRoutesOnlyTheRelativeCostsPath() throws {
        let notice = AssistantMarkdown.inlineAttributed("Review or raise the limit in [Costs](/costs).")
        let link = try XCTUnwrap(notice.runs.compactMap(\.link).first)
        XCTAssertTrue(RootView.isNativeCostsLink(link))
        XCTAssertFalse(RootView.isNativeCostsLink(try XCTUnwrap(URL(string: "https://example.test/costs"))))
        XCTAssertFalse(RootView.isNativeCostsLink(try XCTUnwrap(URL(string: "/costs?other=1"))))
    }

    func testAnswerReadyPushIsQuietInTheForeground() {
        XCTAssertTrue(NotificationManager.foregroundPresentationOptions(for: "ASSISTANT_UPDATE").isEmpty)
        XCTAssertEqual(
            NotificationManager.foregroundPresentationOptions(for: "ASSISTANT_ATTENTION"),
            [.banner, .sound]
        )
    }

    func testNotificationDestinationRejectsMalformedOwnerAndNeverTreatsPathsAsConversationIDs() throws {
        XCTAssertNil(AssistantNotificationDestination(userInfo: ["route": "unknown"]))
        XCTAssertNil(AssistantNotificationDestination(userInfo: ["route": "chat", "agentId": 42]))
        XCTAssertNil(AssistantNotificationDestination(userInfo: ["route": "chat", "agentId": ""]))
        for invalid in ["../private", "https://other.example", "not-an-id"] {
            XCTAssertNil(try notificationDestination(conversation: invalid).conversationID)
        }
        let scoped = try notificationDestination(conversation: notificationSideID.uppercased(), owner: notificationOwner)
        XCTAssertEqual(scoped.conversationID, notificationSideID)
        XCTAssertTrue(scoped.belongsTo(ownerID: notificationOwner))
        XCTAssertFalse(scoped.belongsTo(ownerID: "other-owner"))
        XCTAssertTrue(try notificationDestination().belongsTo(ownerID: notificationOwner), "Route-only legacy notifications remain usable")
    }

    @MainActor
    func testSamePushTokenRegistersForEachServerOwnerScope() async throws {
        let suite = "assistant.push-scope-tests.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let manager = NotificationManager(defaults: defaults)
        var registrations: [(String, String)] = []
        manager.deviceTokenHandler = { token, scope in registrations.append((token, scope)) }

        manager.setRegistrationScope("https://a.test|owner-a")
        manager.handleDeviceToken(Data([0x01, 0xab]))
        while registrations.count < 1 { await Task.yield() }
        manager.setRegistrationScope("https://b.test|owner-b")
        while registrations.count < 2 { await Task.yield() }

        XCTAssertEqual(registrations.map(\.0), ["01ab", "01ab"])
        XCTAssertEqual(registrations.map(\.1), ["https://a.test|owner-a", "https://b.test|owner-b"])
    }

    @MainActor
    func testSamePushTokenRegistersAgainWhenAPNSEnvironmentChanges() async throws {
        let suite = "assistant.push-environment-tests.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let manager = NotificationManager(defaults: defaults)
        var registrations: [(String, String)] = []
        manager.deviceTokenHandler = { token, scope in registrations.append((token, scope)) }

        manager.setRegistrationScope("https://a.test|owner-a|sandbox")
        manager.handleDeviceToken(Data([0x01, 0xab]))
        while registrations.count < 1 { await Task.yield() }
        manager.setRegistrationScope("https://a.test|owner-a|production")
        while registrations.count < 2 { await Task.yield() }

        XCTAssertEqual(registrations.map(\.0), ["01ab", "01ab"])
        XCTAssertEqual(registrations.map(\.1), ["https://a.test|owner-a|sandbox", "https://a.test|owner-a|production"])
    }

    @MainActor
    private func waitForReplyPollFixture(seconds: Double = 3, _ condition: () -> Bool) async throws -> Bool {
        let deadline = ContinuousClock.now.advanced(by: .milliseconds(Int(seconds * 1_000)))
        while !condition(), ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(10))
        }
        return condition()
    }

    @MainActor
    private func requireReplyPollFixtureStage(_ ready: Bool, _ message: String) throws {
        _ = try XCTUnwrap(ready ? true : nil, message)
    }

    private func replyProgressFixture(status: String? = "working") throws -> Data {
        try JSONEncoder().encode(ChatUpdates(taskStatus: status, messages: [], refreshed: [], superseded: nil,
            nextCursor: nil, hasMore: false,
            activity: [ToolActivity(toolName: "fixture.read", status: "executing", step: 1)]))
    }

    private func replyFinalFixture(taskID: String, status: String = "done") throws -> Data {
        try JSONEncoder().encode(ChatUpdates(taskStatus: status,
            messages: [ChatMessage(id: "final-\(taskID)", role: .assistant,
                parts: [.init(type: "text", text: "Fixture result")], metadata: ["taskId": .string(taskID)])],
            refreshed: [], superseded: nil, nextCursor: nil, hasMore: false, activity: []))
    }

    @MainActor
    func testUserCostRefreshInvalidatesOverviewRevision() async throws {
        let model = try await notificationModel()
        let revision = model.costTrackingRevision
        model.invalidateCostTrackingForUserRefresh()
        XCTAssertEqual(model.costTrackingRevision, revision + 1)
    }

    @MainActor
    func testParkedCostRequestReleasesSendBeforeAnotherTurnCompletes() async throws {
        let model = try await notificationModel()
        let first = "33333333-3333-4333-8333-333333333333"
        let second = "44444444-4444-4444-8444-444444444444"
        let path = "/api/mobile/v1/chat/status"
        let waiting = try JSONEncoder().encode(ChatUpdates(taskStatus: "waiting_estimated_cost", messages: [],
            refreshed: [], superseded: nil, nextCursor: nil, hasMore: false, activity: []))
        let secondPoll = expectation(description: "Second request reached its own status poll")
        StubURLProtocol.prime([], paths: [
            "/api/mobile/v1/chat": [.taskStream(body: Data("data: [DONE]\n\n".utf8), taskId: first),
                                    .taskStream(body: Data("data: [DONE]\n\n".utf8), taskId: second)],
            "\(path)?taskId=\(first)": [.success(status: 200, body: waiting)],
            "\(path)?taskId=\(second)": [.held(status: 200, body: try replyFinalFixture(taskID: second), didHold: secondPoll)],
        ])
        defer { StubURLProtocol.retireHeldResponse(path: path, testCaseID: testCaseID) }
        model.send("Synthetic request A")
        let firstSettled = try await waitForReplyPollFixture(seconds: 10) { model.canAdmitOrdinarySend }
        try requireReplyPollFixtureStage(firstSettled, "Parking the first request must release send admission")
        XCTAssertEqual(StubURLProtocol.urls.filter { $0.path == path }.count, 1)
        let revision = model.costTrackingRevision
        model.send("Synthetic request B")
        await fulfillment(of: [secondPoll], timeout: 10)
        try requireReplyPollFixtureStage(StubURLProtocol.isHoldingResponse(path: path), "Second poll must be held before completion")
        XCTAssertEqual(StubURLProtocol.urls.filter { $0.path == "/api/mobile/v1/chat" }.count, 2)
        XCTAssertEqual(model.costTrackingRevision, revision)
        StubURLProtocol.releaseHeldResponse(path: path)
        let secondSettled = try await waitForReplyPollFixture(seconds: 10) {
            model.messages.contains { $0.id == "final-\(second)" } && model.canAdmitOrdinarySend
        }
        try requireReplyPollFixtureStage(secondSettled, "The second request must publish its final reply and release send admission")
        XCTAssertGreaterThan(model.costTrackingRevision, revision)
        model.scenePhaseDidChange(.active)
        XCTAssertGreaterThan(model.costTrackingRevision, revision + 1)
    }

    @MainActor
    func testHeldTalkUtteranceWaitsForAdmissionWithoutReplacingTypedDraft() async throws {
        let model = try await notificationModel()
        let scope = try XCTUnwrap(model.composerDraftScope)
        _ = model.saveComposerDraft("Unrelated typed draft", in: scope)
        let first = "33333333-3333-4333-8333-333333333333"
        let second = "44444444-4444-4444-8444-444444444444"
        let path = "/api/mobile/v1/chat/status"
        let firstPoll = expectation(description: "First task status response is held")
        StubURLProtocol.prime([], paths: [
            "/api/mobile/v1/chat": [.taskStream(body: Data("data: [DONE]\n\n".utf8), taskId: first),
                                    .taskStream(body: Data("data: [DONE]\n\n".utf8), taskId: second)],
            "\(path)?taskId=\(first)": [.held(status: 200, body: try replyFinalFixture(taskID: first), didHold: firstPoll)],
            "\(path)?taskId=\(second)": [.success(status: 200, body: try replyFinalFixture(taskID: second))],
        ])
        defer { StubURLProtocol.retireHeldResponse(path: path, testCaseID: testCaseID) }
        model.send("Synthetic request A")
        await fulfillment(of: [firstPoll], timeout: 10)
        try requireReplyPollFixtureStage(StubURLProtocol.isHoldingResponse(path: path), "First poll must still be held before speaking")
        XCTAssertTrue(model.holdTalkUtterance("Spoken request B", in: scope))
        model.send("Spoken request B", spoken: true)
        XCTAssertEqual(model.heldTalkUtterance(in: scope), "Spoken request B")
        XCTAssertEqual(StubURLProtocol.urls.filter { $0.path == "/api/mobile/v1/chat" }.count, 1)
        StubURLProtocol.releaseHeldResponse(path: path)
        let ready = try await waitForReplyPollFixture { model.canAdmitOrdinarySend }
        try requireReplyPollFixtureStage(ready, "Releasing the first poll must reopen admission")
        let snapshot = try XCTUnwrap(model.composerDraftSnapshot(in: scope))
        model.send("Spoken request B", spoken: true,
                   composerDraftContext: .init(origin: snapshot, localDraft: snapshot.text))
        XCTAssertTrue(model.talkTurnWasAdmitted("Spoken request B", in: scope))
        XCTAssertNil(model.heldTalkUtterance(in: scope))
        XCTAssertEqual(model.composerDraft(in: scope), "Unrelated typed draft")
        let settled = try await waitForReplyPollFixture { model.messages.contains { $0.id == "final-\(second)" } }
        XCTAssertTrue(settled)
    }

    @MainActor
    func testChangedActivityStartsAHeldFollowBeforeQuietBackoff() async throws {
        let model = try await notificationModel()
        let path = "/api/mobile/v1/chat/status"
        let taskID = "33333333-3333-4333-8333-333333333333"
        let progressPoll = expectation(description: "First status request reached the progress fixture")
        StubURLProtocol.prime([], paths: [
            "/api/mobile/v1/chat": [.taskStream(body: Data("data: [DONE]\n\n".utf8), taskId: taskID)],
            "\(path)?taskId=\(taskID)": [
                .held(status: 200, body: try replyProgressFixture(), didHold: progressPoll),
                .held(status: 200, body: try replyFinalFixture(taskID: taskID)),
            ],
        ])
        defer { StubURLProtocol.retireHeldResponse(path: path, testCaseID: testCaseID) }
        model.send("Show fixture progress")
        // Wait for admission and initial transport before testing progress propagation.
        await fulfillment(of: [progressPoll], timeout: 10)
        try requireReplyPollFixtureStage(StubURLProtocol.isHoldingResponse(path: path), "Missing first status poll")
        XCTAssertTrue(model.toolActivity.isEmpty)
        StubURLProtocol.releaseHeldResponse(path: path)
        let sawProgress = try await waitForReplyPollFixture { model.toolActivity.first?.toolName == "fixture.read" }
        try requireReplyPollFixtureStage(sawProgress, "The first poll must publish the fixture activity")
        // Anchor to accepted activity, not send/receipt startup. The previous
        // 1500ms gap cannot have a held follow inside this 1000ms window.
        let heldBeforeQuietGap = try await waitForReplyPollFixture(seconds: 1) {
            StubURLProtocol.isHoldingResponse(path: path)
        }
        XCTAssertTrue(heldBeforeQuietGap, "Changed activity should select the existing 250ms news cadence")
        XCTAssertFalse(model.messages.contains { $0.id == "final-\(taskID)" })
        StubURLProtocol.releaseHeldResponse(path: path)
        let settled = try await waitForReplyPollFixture { !model.isSending }
        XCTAssertTrue(settled)
        XCTAssertTrue(model.messages.contains { $0.id == "final-\(taskID)" })
        XCTAssertEqual(StubURLProtocol.urls.filter { $0.path == path }.count, 2)
    }

    @MainActor
    func testRepeatedActivityAndOmittedStatusKeepQuietBackoffInAppModel() async throws {
        let model = try await notificationModel()
        let path = "/api/mobile/v1/chat/status"
        let taskID = "33333333-3333-4333-8333-333333333333"
        StubURLProtocol.prime([], paths: [
            "/api/mobile/v1/chat": [.taskStream(body: Data("data: [DONE]\n\n".utf8), taskId: taskID)],
            path: [.success(status: 200, body: try replyProgressFixture()),
                   .success(status: 200, body: try replyProgressFixture(status: nil)),
                   .held(status: 200, body: try replyFinalFixture(taskID: taskID))],
        ])
        defer { StubURLProtocol.retireHeldResponse(path: path, testCaseID: testCaseID) }
        model.send("Repeat fixture progress")
        let held = try await waitForReplyPollFixture(seconds: 5) { StubURLProtocol.isHoldingResponse(path: path) }
        XCTAssertTrue(held)
        let requests = StubURLProtocol.requestTimeline.filter { $0.path == path }
        XCTAssertEqual(requests.count, 3)
        if requests.count == 3 {
            XCTAssertGreaterThanOrEqual(requests[2].uptime - requests[1].uptime, 1.45,
                "Repeated activity with an omitted optional status must not use the 250ms news cadence")
        }
        StubURLProtocol.releaseHeldResponse(path: path)
        let settled = try await waitForReplyPollFixture { !model.isSending }
        XCTAssertTrue(settled)
    }

    @MainActor
    func testCancellationDuringChangedProgressSettlesWithoutFurtherReplyPolls() async throws {
        let model = try await notificationModel()
        let path = "/api/mobile/v1/chat/status"
        let taskID = "33333333-3333-4333-8333-333333333333"
        StubURLProtocol.prime([], paths: [
            "/api/mobile/v1/chat": [.taskStream(body: Data("data: [DONE]\n\n".utf8), taskId: taskID)],
            path: [.success(status: 200, body: try replyProgressFixture()),
                   .held(status: 200, body: try replyFinalFixture(taskID: taskID, status: "cancelled"))],
            "/api/mobile/v1/activity/\(taskID)": [
                .success(status: 200, body: Data(#"{"ok":true,"cancelled":true,"effectStatus":"unknown"}"#.utf8))],
        ])
        defer { StubURLProtocol.retireHeldResponse(path: path, testCaseID: testCaseID) }
        model.send("Cancel fixture progress")
        let sawProgress = try await waitForReplyPollFixture { !model.toolActivity.isEmpty }
        XCTAssertTrue(sawProgress)
        model.cancelSend()
        let held = try await waitForReplyPollFixture { StubURLProtocol.isHoldingResponse(path: path) }
        XCTAssertTrue(held)
        StubURLProtocol.releaseHeldResponse(path: path)
        let settled = try await waitForReplyPollFixture { !model.isSending && !model.isCancellingSend }
        XCTAssertTrue(settled)
        let count = StubURLProtocol.urls.filter { $0.path == path }.count
        try await Task.sleep(for: .milliseconds(350))
        XCTAssertEqual(StubURLProtocol.urls.filter { $0.path == path }.count, count)
        XCTAssertEqual(StubURLProtocol.urls.filter { $0.path == "/api/mobile/v1/activity/\(taskID)" }.count, 1)
    }

    @MainActor
    func testReplacedOwnerCannotPublishHeldReplyProgressIntoNewTurn() async throws {
        let suite = "assistant.reply-progress-owner.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        defaults.set(true, forKey: "assistant.push-prompted")
        let model = AppModel(apiClient: makeClient(), defaults: defaults, storeConnectionToken: { _ in })
        model.scenePhaseDidChange(.background)
        StubURLProtocol.primeBootstrap(try notificationBootstrap())
        await model.refreshAll(reportFailure: false)
        let path = "/api/mobile/v1/chat/status"
        let taskID = "33333333-3333-4333-8333-333333333333"
        StubURLProtocol.prime([], paths: [
            "/api/mobile/v1/chat": [
                .taskStream(body: Data("data: [DONE]\n\n".utf8), taskId: taskID),
                .stream(body: Data())],
            path: [.success(status: 200, body: try replyProgressFixture()),
                   .held(status: 200, body: try replyFinalFixture(taskID: taskID))],
            "/api/mobile/v1/bootstrap": [.success(status: 200,
                body: try notificationBootstrap(owner: "replacement-progress-owner"))],
            "/api/mobile/v1/overview": [.success(status: 401, body: Data())],
        ])
        defer { StubURLProtocol.retireHeldResponse(path: path, testCaseID: testCaseID) }
        model.send("Old owner progress")
        let held = try await waitForReplyPollFixture { StubURLProtocol.isHoldingResponse(path: path) }
        XCTAssertTrue(held)
        let saved = await model.saveConnection(serverURL: "https://candidate.test", token: "fixture-token")
        XCTAssertTrue(saved)
        XCTAssertEqual(model.bootstrap?.identity.id, "replacement-progress-owner")
        model.send("New owner turn")
        let sent = try await waitForReplyPollFixture {
            StubURLProtocol.urls.filter { $0.path == "/api/mobile/v1/chat" }.count == 2
        }
        XCTAssertTrue(sent)
        StubURLProtocol.releaseHeldResponse(path: path)
        try await Task.sleep(for: .milliseconds(350))
        XCTAssertTrue(model.isSending, "An old response must not settle the replacement owner's turn")
        XCTAssertFalse(model.messages.contains { $0.id == "final-\(taskID)" })
        XCTAssertTrue(model.toolActivity.isEmpty, "Old progress must not repopulate the replacement owner")
        XCTAssertEqual(StubURLProtocol.urls.filter { $0.path == path }.count, 2,
                       "The retired old poll must not schedule another follow")
        // End the intentionally open replacement fixture without issuing a write.
        StubURLProtocol.appendStream(Data("data: [DONE]\n\n".utf8))
    }

    @MainActor
    func testNextOrdinaryTurnStartsWithAFreshReplyProgressSnapshot() async throws {
        let suite = "assistant.send-settlement-next-turn.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        defaults.set(true, forKey: "assistant.push-prompted")
        let surfaces = RecordingAppSystemSurfaces()
        let model = try await notificationModel(isolatedDefaults: defaults, systemSurfaces: surfaces)
        surfaces.armFinishHolding()
        let path = "/api/mobile/v1/chat/status"
        let taskIDs = ["33333333-3333-4333-8333-333333333333", "44444444-4444-4444-8444-444444444444"]
        let sendStartedAt = ProcessInfo.processInfo.systemUptime
        StubURLProtocol.prime([], paths: [
            "/api/mobile/v1/chat": taskIDs.map { .taskStream(body: Data("data: [DONE]\n\n".utf8), taskId: $0) },
            path: [
                .success(status: 200, body: try replyProgressFixture()),
                .held(status: 200, body: try replyFinalFixture(taskID: taskIDs[0])),
                .held(status: 200, body: try replyProgressFixture()),
                .held(status: 200, body: try replyFinalFixture(taskID: taskIDs[1])),
            ],
        ])
        defer { StubURLProtocol.retireHeldResponse(path: path, testCaseID: testCaseID) }
        defer { surfaces.releaseAllFinishes() }

        func diagnostics() -> String {
            let timeline = StubURLProtocol.requestTimeline.suffix(12).map {
                "\($0.uptime - sendStartedAt)s: \($0.method) \($0.path)"
            }
            let activity = model.toolActivity.prefix(8).map { "\($0.toolName):\($0.status)" }
            let visibleError = model.errorMessage ?? "none"
            return "elapsed=\(ProcessInfo.processInfo.systemUptime - sendStartedAt)s; "
                + "sending=\(model.isSending); settling=\(model.isSettlingOrdinaryTurn); "
                + "admissionReady=\(model.canAdmitOrdinarySend); display=\(String(describing: model.sendDisplayState?.phase)); "
                + "toolActivity=\(activity); error=\(visibleError); requests=\(timeline)"
        }
        func requestCount(_ path: String) -> Int {
            StubURLProtocol.urls.filter { $0.path == path }.count
        }
        func hasTaskPoll(_ taskID: String) -> Bool {
            StubURLProtocol.urls.contains { url in
                guard url.path == path,
                      let query = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems else { return false }
                return query.contains { $0.name == "taskId" && $0.value == taskID }
            }
        }

        let chatPath = "/api/mobile/v1/chat"
        let firstTask = taskIDs[0]
        let prematureText = "Fixture turn 1"
        model.send("Fixture turn 0")
        // A loaded CI simulator can take more than three seconds to start its first request.
        let firstProgress = try await waitForReplyPollFixture(seconds: 10) {
            requestCount(path) >= 1 && !model.toolActivity.isEmpty
        }
        try requireReplyPollFixtureStage(firstProgress, "First turn did not expose progress. \(diagnostics())")
        let firstUserMessage = try XCTUnwrap(
            model.messages.first { $0.role == .user && $0.text == "Fixture turn 0" },
            "The first send must have one observable optimistic USER message. \(diagnostics())"
        )
        let firstFinalHeld = try await waitForReplyPollFixture(seconds: 1) {
            requestCount(path) >= 2 && StubURLProtocol.isHoldingResponse(path: path)
        }
        try requireReplyPollFixtureStage(firstFinalHeld, "First terminal status was not held. \(diagnostics())")
        StubURLProtocol.releaseHeldResponse(path: path)

        let settlementHeld = try await waitForReplyPollFixture {
            surfaces.finishCount >= 1
        }
        try requireReplyPollFixtureStage(settlementHeld, "Post-reply system-surface settlement was not held. \(diagnostics())")
        XCTAssertTrue(model.messages.contains { $0.id == "final-\(firstTask)" }, diagnostics())
        XCTAssertFalse(model.isSending, "A terminal reply should stop the working indicator. \(diagnostics())")
        XCTAssertTrue(model.isSettlingOrdinaryTurn, "Post-reply work must remain observable. \(diagnostics())")
        XCTAssertFalse(model.canAdmitOrdinarySend, "The next turn must wait for settlement. \(diagnostics())")
        XCTAssertFalse(model.canCancelCurrentSend, "A terminal task cannot be stopped during local settlement.")
        XCTAssertEqual(
            ChatComposerActionPolicy.followUpDraftNotice(
                hasDraft: true, isSending: false, canCancel: false, isCancelling: false,
                formAdmissionPending: false, hasUnresolvedTurn: true, isSettling: true
            ),
            "Your draft stays here. Finishing this turn before another message can be sent."
        )

        model.send("Fixture turn 1")
        XCTAssertEqual(requestCount(chatPath), 1,
                       "A premature send must be rejected without creating another POST. \(diagnostics())")
        XCTAssertFalse(model.messages.contains { $0.role == .user && $0.text == prematureText },
                       "The rejected send must not create an optimistic user row.")

        surfaces.releaseFinish()
        let becameReady = try await waitForReplyPollFixture { model.canAdmitOrdinarySend }
        XCTAssertTrue(becameReady, "Settlement release did not reopen admission. \(diagnostics())")
        XCTAssertFalse(model.isSettlingOrdinaryTurn, diagnostics())

        model.send("Fixture turn 1")
        let secondPostAndTask = try await waitForReplyPollFixture {
            requestCount(chatPath) == 2 && hasTaskPoll(taskIDs[1]) && StubURLProtocol.isHoldingResponse(path: path)
        }
        try requireReplyPollFixtureStage(
            secondPostAndTask,
            "The second POST and its task-id poll must arrive before its held progress response. \(diagnostics())"
        )
        let secondUserMessage = try XCTUnwrap(
            model.messages.first { $0.role == .user && $0.text == "Fixture turn 1" },
            "The admitted second send must have one observable optimistic USER message. \(diagnostics())"
        )
        XCTAssertEqual(requestCount(chatPath), 2, "The admitted second send must happen exactly once. \(diagnostics())")
        XCTAssertTrue(model.isSending, diagnostics())
        XCTAssertFalse(model.canAdmitOrdinarySend, diagnostics())
        XCTAssertTrue(model.toolActivity.isEmpty,
                      "The second poll has not been released, so it must not inherit first-turn progress. \(diagnostics())")
        let chatRequests = StubURLProtocol.requests.filter {
            $0.0 == "POST" && $0.1.path == chatPath
        }
        XCTAssertEqual(chatRequests.count, 2, diagnostics())
        let sends: [[String: Any]] = try chatRequests.map { request in
            try XCTUnwrap(JSONSerialization.jsonObject(with: request.3) as? [String: Any],
                          "Each captured chat POST must decode as an object. \(diagnostics())")
        }
        XCTAssertEqual(sends.count, 2, diagnostics())
        XCTAssertNotEqual(firstUserMessage.id, secondUserMessage.id, "Each admitted turn needs its own optimistic USER row.")

        func submittedUserMessage(_ body: [String: Any]) throws -> (id: String, text: String) {
            let messages = try XCTUnwrap(body["messages"] as? [[String: Any]],
                                         "The captured request must retain its messages array. \(diagnostics())")
            XCTAssertEqual(messages.count, 1,
                           "Each chat POST must encode exactly its own turn, without flattening or dropping history implicitly.")
            let message = try XCTUnwrap(messages.first, "Expected one encoded message. \(diagnostics())")
            let messageID = try XCTUnwrap(message["id"] as? String, "Wire message ID must be present.")
            XCTAssertNotNil(UUID(uuidString: messageID), "Wire message ID must be a UUID.")
            XCTAssertEqual(message["role"] as? String, "user")
            let parts = try XCTUnwrap(message["parts"] as? [[String: Any]], "Wire message parts must be present.")
            XCTAssertEqual(parts.count, 1, "Each fixture turn is one exact text part.")
            let part = try XCTUnwrap(parts.first, "Expected one text part.")
            XCTAssertEqual(part["type"] as? String, "text")
            let text = try XCTUnwrap(part["text"] as? String, "Wire text must be present.")
            return (messageID, text)
        }
        let firstWireMessage = try submittedUserMessage(sends[0])
        let secondWireMessage = try submittedUserMessage(sends[1])
        XCTAssertNotEqual(firstWireMessage.id, secondWireMessage.id,
                          "Each admitted POST needs its own actual client wire-message UUID.")
        XCTAssertEqual(firstWireMessage.text, "Fixture turn 0", "First POST must preserve its exact turn text. \(diagnostics())")
        XCTAssertEqual(secondWireMessage.text, "Fixture turn 1", "Second POST must preserve its exact turn text. \(diagnostics())")
        let firstOperationID = try XCTUnwrap(sends[0]["clientOperationId"] as? String)
        let secondOperationID = try XCTUnwrap(sends[1]["clientOperationId"] as? String)
        XCTAssertNotEqual(firstOperationID, secondOperationID,
                          "Each admitted turn must retain a distinct operation identity. \(diagnostics())")
        let conversationID = try XCTUnwrap(sends[0]["conversationId"] as? String)
        XCTAssertEqual(sends[1]["conversationId"] as? String, conversationID,
                       "Both ordered turns must remain in the same captured conversation. \(diagnostics())")
        XCTAssertEqual(conversationID, model.conversationId, "Wire conversation must match the active model scope. \(diagnostics())")

        StubURLProtocol.releaseHeldResponse(path: path)
        let secondProgressAndFinalHeld = try await waitForReplyPollFixture(seconds: 1) {
            requestCount(path) >= 4 && !model.toolActivity.isEmpty && StubURLProtocol.isHoldingResponse(path: path)
        }
        try requireReplyPollFixtureStage(
            secondProgressAndFinalHeld,
            "Identical progress must be observed as fresh for the second poll invocation. \(diagnostics())"
        )
        XCTAssertEqual(model.toolActivity.first?.toolName, "fixture.read", diagnostics())
        XCTAssertTrue(StubURLProtocol.isHoldingResponse(path: path), diagnostics())
    }

    @MainActor
    func testOldSettlementCannotReleaseReplacementOwnersHeldSettlement() async throws {
        let suite = "assistant.send-settlement-owner-swap.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        defaults.set(true, forKey: "assistant.push-prompted")
        let surfaces = RecordingAppSystemSurfaces()
        let model = try await notificationModel(isolatedDefaults: defaults, systemSurfaces: surfaces)
        surfaces.armFinishHolding()
        let statusPath = "/api/mobile/v1/chat/status"
        let chatPath = "/api/mobile/v1/chat"
        let taskIDs = ["33333333-3333-4333-8333-333333333333", "44444444-4444-4444-8444-444444444444"]
        let sendStartedAt = ProcessInfo.processInfo.systemUptime
        StubURLProtocol.prime([], paths: [
            chatPath: taskIDs.map { .taskStream(body: Data("data: [DONE]\n\n".utf8), taskId: $0) },
            statusPath: [
                .success(status: 200, body: try replyProgressFixture()),
                .held(status: 200, body: try replyFinalFixture(taskID: taskIDs[0])),
                .success(status: 200, body: try replyProgressFixture()),
                .held(status: 200, body: try replyFinalFixture(taskID: taskIDs[1])),
            ],
            "/api/mobile/v1/bootstrap": [
                .success(status: 200, body: try notificationBootstrap(owner: "replacement-settlement-owner")),
            ],
            "/api/mobile/v1/overview": [.success(status: 401, body: Data())],
        ])
        defer { StubURLProtocol.retireHeldResponse(path: statusPath, testCaseID: testCaseID) }
        defer { surfaces.releaseAllFinishes() }

        func diagnostics() -> String {
            let timeline = StubURLProtocol.requestTimeline.suffix(14).map {
                "\($0.uptime - sendStartedAt)s: \($0.method) \($0.path)"
            }
            return "elapsed=\(ProcessInfo.processInfo.systemUptime - sendStartedAt)s; "
                + "owner=\(model.bootstrap?.identity.id ?? "none"); "
                + "sending=\(model.isSending); settling=\(model.isSettlingOrdinaryTurn); "
                + "admissionReady=\(model.canAdmitOrdinarySend); finishes=\(surfaces.finishCount)/\(surfaces.finishReturnedCount); "
                + "requests=\(timeline)"
        }
        func requestCount(_ path: String) -> Int {
            StubURLProtocol.urls.filter { $0.path == path }.count
        }
        func replacementTaskPollCount(
            in snapshot: StubURLProtocol.DiagnosticRequestSnapshot
        ) -> Int? {
            guard !snapshot.statusGetsTruncated,
                  let secondChatPost = snapshot.secondChatPost,
                  let replacementAuthorization = secondChatPost.authorization,
                  !replacementAuthorization.isEmpty else { return nil }
            return min(8, snapshot.statusGets.filter { request in
                guard request.authorization == replacementAuthorization,
                      let statusComponents = URLComponents(url: request.url, resolvingAgainstBaseURL: false) else {
                    return false
                }
                return statusComponents.queryItems?.contains {
                    $0.name == "taskId" && $0.value == taskIDs[1]
                } == true
            }.count)
        }
        func replacementStreamReady(
            in snapshot: StubURLProtocol.DiagnosticRequestSnapshot
        ) -> Bool? {
            guard let secondChatPost = snapshot.secondChatPost,
                  let authorization = secondChatPost.authorization,
                  !authorization.isEmpty,
                  let body = try? JSONSerialization.jsonObject(with: secondChatPost.body) as? [String: Any],
                  let operationID = body["clientOperationId"] as? String else { return nil }
            return StubURLProtocol.tryIsStreamReady(operationId: operationID, authorization: authorization)
        }
        var replacementStatusBaseline: Int?
        var replacementChatPostObserved: Bool?
        var fixtureStreamCallbacksDelivered: Bool?
        var fixtureStreamReady: Bool?
        var workingPhaseObserved: Bool?
        var statusRequestsSinceReplacementSend: Int?
        var correlatedReplacementTaskPollCount: Int?

        func replacementStageDiagnostics() -> String {
            let chatPost = replacementChatPostObserved.map { String($0) } ?? "unknown"
            let callbacksDelivered = fixtureStreamCallbacksDelivered.map { String($0) } ?? "unknown"
            let workingPhase = workingPhaseObserved.map { String($0) } ?? "unknown"
            let statusRequests = statusRequestsSinceReplacementSend.map { String($0) } ?? "unknown"
            let replacementTaskPolls = correlatedReplacementTaskPollCount.map { String($0) } ?? "unknown"
            let firstPollObserved = correlatedReplacementTaskPollCount.map { String($0 > 0) } ?? "unknown"
            return "replacementStages={chatPost=\(chatPost), "
                + "fixtureCallbacks=\(callbacksDelivered), "
                + "fixtureReady=\(fixtureStreamReady.map { String($0) } ?? "unknown"), "
                + "workingPhaseObserved=\(workingPhase), "
                + "statusRequestsSinceReplacementSend=\(statusRequests), "
                + "replacementTaskPolls=\(replacementTaskPolls), "
                + "firstReplacementPoll=\(firstPollObserved), admittedTask=unknown}"
        }

        model.send("Old owner turn")
        let firstFinalHeld = try await waitForReplyPollFixture {
            requestCount(statusPath) >= 2 && StubURLProtocol.isHoldingResponse(path: statusPath)
        }
        try requireReplyPollFixtureStage(firstFinalHeld, "Old-owner terminal response was not held. \(diagnostics())")
        StubURLProtocol.releaseHeldResponse(path: statusPath)
        let firstSettlementHeld = try await waitForReplyPollFixture { surfaces.finishCount == 1 }
        try requireReplyPollFixtureStage(firstSettlementHeld, "Old-owner settlement was not held. \(diagnostics())")
        XCTAssertTrue(model.isSettlingOrdinaryTurn, diagnostics())
        XCTAssertFalse(model.canAdmitOrdinarySend, diagnostics())

        surfaces.pauseFinishHolding()
        let saved = await model.saveConnection(serverURL: "https://candidate.test", token: "fixture-token")
        surfaces.armFinishHolding()
        try requireReplyPollFixtureStage(saved, "The replacement owner fixture must reset the prior settlement. \(diagnostics())")
        XCTAssertEqual(model.bootstrap?.identity.id, "replacement-settlement-owner")
        XCTAssertFalse(model.isSettlingOrdinaryTurn, diagnostics())
        XCTAssertTrue(model.canAdmitOrdinarySend, diagnostics())

        replacementStatusBaseline = StubURLProtocol
            .diagnosticRequestSnapshot(testCaseID: testCaseID)?.statusGetCount
        StubURLProtocol.captureReplacementTaskStream(testCaseID: testCaseID)
        model.send("Replacement owner turn")
        let replacementStreamID = model.sendDisplayState?.streamID
        let secondFinalHeld = try await waitForReplyPollFixture {
            if let snapshot = StubURLProtocol.diagnosticRequestSnapshot(testCaseID: testCaseID) {
                replacementChatPostObserved = snapshot.chatPostCount >= 2
                fixtureStreamCallbacksDelivered = StubURLProtocol
                    .replacementTaskStreamCallbacksDelivered(testCaseID: testCaseID)
                fixtureStreamReady = replacementStreamReady(in: snapshot)
                if let replacementStreamID,
                   model.sendDisplayState?.streamID == replacementStreamID,
                   model.sendDisplayState?.phase == .working {
                    workingPhaseObserved = true
                } else if workingPhaseObserved == nil {
                    workingPhaseObserved = false
                }
                if let replacementStatusBaseline {
                    statusRequestsSinceReplacementSend = min(
                        8,
                        max(0, snapshot.statusGetCount - replacementStatusBaseline)
                    )
                }
                correlatedReplacementTaskPollCount = replacementTaskPollCount(in: snapshot)
            }
            return requestCount(statusPath) >= 4 && StubURLProtocol.isHoldingResponse(path: statusPath)
        }
        try requireReplyPollFixtureStage(
            secondFinalHeld,
            "Replacement-owner terminal response was not held. \(diagnostics()) \(replacementStageDiagnostics())"
        )
        StubURLProtocol.releaseHeldResponse(path: statusPath)
        let secondSettlementHeld = try await waitForReplyPollFixture { surfaces.finishCount == 2 }
        try requireReplyPollFixtureStage(secondSettlementHeld, "Replacement-owner settlement was not held. \(diagnostics())")
        XCTAssertTrue(model.isSettlingOrdinaryTurn, diagnostics())
        XCTAssertFalse(model.canAdmitOrdinarySend, diagnostics())

        surfaces.releaseFinish(0)
        let oldSettlementReturned = try await waitForReplyPollFixture {
            surfaces.finishReturnedCount >= 1
        }
        try requireReplyPollFixtureStage(oldSettlementReturned, "The retired settlement did not return. \(diagnostics())")
        XCTAssertTrue(model.isSettlingOrdinaryTurn,
                      "The old settlement must not clear the replacement owner's active readiness fence. \(diagnostics())")
        XCTAssertFalse(model.canAdmitOrdinarySend, diagnostics())
        XCTAssertEqual(requestCount(chatPath), 2, "Exactly one send per owner was admitted. \(diagnostics())")

        surfaces.releaseFinish(1)
        let replacementSettled = try await waitForReplyPollFixture { model.canAdmitOrdinarySend }
        try requireReplyPollFixtureStage(replacementSettled, "The matching settlement did not release admission. \(diagnostics())")
        XCTAssertFalse(model.isSettlingOrdinaryTurn, diagnostics())
    }

    @MainActor
    func testHeldKnownFailureKeepsDraftAndReadinessFencedAcrossOwnerReplacement() async throws {
        let suite = "assistant.send-settlement-known-failure.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        defaults.set(true, forKey: "assistant.push-prompted")
        let surfaces = RecordingAppSystemSurfaces()
        let model = try await notificationModel(isolatedDefaults: defaults, systemSurfaces: surfaces)
        surfaces.armFinishHolding()
        let chatPath = "/api/mobile/v1/chat"
        let statusPath = "/api/mobile/v1/chat/status"
        let firstTask = "33333333-3333-4333-8333-333333333333"
        StubURLProtocol.prime([], paths: [
            chatPath: [
                .success(status: 400, body: Data(#"{"error":"Synthetic known rejection"}"#.utf8)),
                .taskStream(body: Data("data: [DONE]\n\n".utf8), taskId: firstTask),
            ],
            "\(statusPath)?taskId=\(firstTask)": [
                .held(status: 200, body: try replyFinalFixture(taskID: firstTask)),
            ],
            "/api/mobile/v1/bootstrap": [
                .success(status: 200, body: try notificationBootstrap(owner: "replacement-failure-owner")),
            ],
            "/api/mobile/v1/overview": [.success(status: 401, body: Data())],
            "/api/mobile/v1/workspace": [.success(status: 401, body: Data())],
        ])
        defer {
            StubURLProtocol.retireHeldResponse(path: statusPath, testCaseID: testCaseID)
            surfaces.releaseAllFinishes()
        }

        func chatPosts() -> Int { StubURLProtocol.urls.filter { $0.path == chatPath }.count }
        func diagnostics() -> String {
            "owner=\(model.bootstrap?.identity.id ?? "none"); sending=\(model.isSending); "
                + "settling=\(model.isSettlingOrdinaryTurn); ready=\(model.canAdmitOrdinarySend); "
                + "finishes=\(surfaces.finishCount)/\(surfaces.finishReturnedCount); posts=\(chatPosts()); "
                + "draft=\(model.restorableDraft ?? "none"); error=\(model.errorMessage ?? "none")"
        }

        let originalDraft = "Preserve this rejected draft"
        model.send(originalDraft)
        let failedSettlementHeld = try await waitForReplyPollFixture {
            surfaces.finishCount == 1
        }
        try requireReplyPollFixtureStage(failedSettlementHeld, "The known failure did not reach held local settlement. \(diagnostics())")
        XCTAssertFalse(model.isSending, diagnostics())
        XCTAssertTrue(model.isSettlingOrdinaryTurn, "Known failures need the same visible settlement fence. \(diagnostics())")
        XCTAssertFalse(model.canAdmitOrdinarySend, diagnostics())
        XCTAssertFalse(model.canCancelCurrentSend, "A failed request has no active task to stop.")
        XCTAssertEqual(model.restorableDraft, originalDraft, "Known failure returns the exact submitted draft. \(diagnostics())")
        XCTAssertEqual(chatPosts(), 1, diagnostics())

        model.send("Do not replay while the failed turn settles")
        XCTAssertEqual(chatPosts(), 1, "The held failure settlement must reject a new chat POST. \(diagnostics())")

        surfaces.pauseFinishHolding()
        let saved = await model.saveConnection(serverURL: "https://candidate.test", token: "fixture-token")
        surfaces.armFinishHolding()
        try requireReplyPollFixtureStage(saved, "Replacement owner fixture must complete. \(diagnostics())")
        XCTAssertEqual(model.bootstrap?.identity.id, "replacement-failure-owner", diagnostics())
        XCTAssertFalse(model.isSettlingOrdinaryTurn, diagnostics())
        XCTAssertTrue(model.canAdmitOrdinarySend, diagnostics())

        model.send("Replacement owner's independent turn")
        // The replacement turn posts and then polls; a loaded CI simulator has taken over 3 s.
        let replacementPollHeld = try await waitForReplyPollFixture(seconds: 10) {
            StubURLProtocol.isHoldingResponse(path: statusPath)
        }
        try requireReplyPollFixtureStage(replacementPollHeld, "The replacement task did not poll. \(diagnostics())")
        StubURLProtocol.releaseHeldResponse(path: statusPath)
        let newOwnerSettlementHeld = try await waitForReplyPollFixture {
            chatPosts() == 2 && surfaces.finishCount == 2
        }
        try requireReplyPollFixtureStage(newOwnerSettlementHeld, "The replacement owner's turn did not reach settlement. \(diagnostics())")
        XCTAssertTrue(model.isSettlingOrdinaryTurn, diagnostics())
        XCTAssertFalse(model.canAdmitOrdinarySend, diagnostics())

        surfaces.releaseFinish(0)
        let retiredFailureReturned = try await waitForReplyPollFixture { surfaces.finishReturnedCount >= 1 }
        try requireReplyPollFixtureStage(retiredFailureReturned, "The old known-failure settlement did not return. \(diagnostics())")
        XCTAssertTrue(model.isSettlingOrdinaryTurn,
                      "A retired failed turn cannot clear the replacement owner's settlement. \(diagnostics())")
        XCTAssertFalse(model.canAdmitOrdinarySend, diagnostics())
        XCTAssertEqual(chatPosts(), 2, diagnostics())

        surfaces.releaseFinish(1)
        let replacementSettled = try await waitForReplyPollFixture { model.canAdmitOrdinarySend }
        try requireReplyPollFixtureStage(replacementSettled, "The matching replacement settlement did not release readiness. \(diagnostics())")
        XCTAssertFalse(model.isSettlingOrdinaryTurn, diagnostics())
    }

    @MainActor
    func testNilTokenCardFormPollKeepsComposerFencedDuringHeldSettlement() async throws {
        let suite = "assistant.send-settlement-card-form.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        defaults.set(true, forKey: "assistant.push-prompted")
        let surfaces = RecordingAppSystemSurfaces()
        let fixtureStorage = AppModelCardFormDraftMemoryStorage()
        let fixtureIdentity = AppModelCardFormSessionIdentityStore(sessionId: "fffffff1-1111-4111-8111-111111111111")
        let sessionFactory: CardFormMobileSessionFactory = { serverIdentity, ownerId in
            try CardFormMobileSession(
                serverIdentity: serverIdentity,
                ownerId: ownerId,
                identityStore: fixtureIdentity,
                draftStorage: fixtureStorage
            )
        }
        let model = try await notificationModel(
            isolatedDefaults: defaults,
            cardFormMobileSessionFactory: sessionFactory,
            systemSurfaces: surfaces
        )
        surfaces.armFinishHolding()
        let taskID = UUID().uuidString.lowercased()
        let messageID = UUID().uuidString.lowercased()
        let form = CardFormDescriptor(
            cardId: UUID().uuidString.lowercased(),
            cardRevisionId: UUID().uuidString.lowercased(),
            formId: UUID().uuidString.lowercased(),
            title: "Fixture form",
            submitLabel: "Send",
            serverAction: .submitOwnerChatTurn,
            fields: [CardFormField(id: "answer", type: .text, label: "Answer", required: true)]
        )
        StubURLProtocol.prime([], paths: [
            "/api/mobile/v1/chat/forms": [
                .success(status: 202, body: Data("{\"ok\":true,\"taskId\":\"\(taskID)\",\"messageId\":\"\(messageID)\",\"status\":\"running\",\"messageCursor\":\"form-cursor\",\"queueGeneration\":1}".utf8)),
            ],
            "/api/mobile/v1/chat/status": [
                .success(status: 200, body: try replyProgressFixture()),
                .success(status: 200, body: try replyFinalFixture(taskID: taskID)),
                // The accepted form starts its own status observer alongside
                // pollForReply; leave a terminal response for the poll whichever
                // consumer receives the first terminal fixture.
                .success(status: 200, body: try replyFinalFixture(taskID: taskID)),
            ],
            "/api/mobile/v1/overview": [.success(status: 401, body: Data())],
            "/api/mobile/v1/workspace": [.success(status: 401, body: Data())],
        ])
        defer { surfaces.releaseAllFinishes() }

        let (scope, _) = try await model.openCardForm(form)
        XCTAssertEqual(scope.ownerId, "notification-owner")
        XCTAssertEqual(scope.sessionId, "fffffff1-1111-4111-8111-111111111111")
        let identityRequests = fixtureIdentity.readRequests
        XCTAssertFalse(identityRequests.isEmpty)
        XCTAssertTrue(identityRequests.allSatisfy {
            $0.serverIdentity == "https://assistant.test" && $0.ownerId == "notification-owner"
        })
        let listedPartitions = await fixtureStorage.listedPartitions()
        XCTAssertFalse(listedPartitions.isEmpty)
        XCTAssertTrue(listedPartitions.allSatisfy {
            $0.ownerId == "notification-owner" && $0.sessionId == "fffffff1-1111-4111-8111-111111111111"
        })
        let persistedScopes = await fixtureStorage.scopes()
        XCTAssertEqual(persistedScopes, [scope], "Draft persistence must stay inside the scoped owner/session partition.")
        _ = try await model.setCardFormValue(
            scope: scope, form: form, fieldId: "answer", value: .text("Reviewed value")
        )
        model.attachCardFormToComposer(scope: scope, form: form)
        model.sendCardForm("Reviewed form answer", onFrozen: {})

        let admissionDeadline = ContinuousClock.now.advanced(by: .seconds(3))
        var persistedAdmission = await fixtureStorage.draft(scope: scope)
        while persistedAdmission?.phase != .accepted(CardFormAdmissionReceipt(
            taskId: taskID, messageId: messageID, taskStatus: "running", queueGeneration: 1,
            created: false, dispatch: nil
        )), ContinuousClock.now < admissionDeadline {
            try await Task.sleep(for: .milliseconds(10))
            persistedAdmission = await fixtureStorage.draft(scope: scope)
        }
        try requireReplyPollFixtureStage(
            persistedAdmission?.phase == .accepted(CardFormAdmissionReceipt(
                taskId: taskID, messageId: messageID, taskStatus: "running", queueGeneration: 1,
                created: false, dispatch: nil
            )),
            "The 202 response must be a recognized accepted receipt persisted before poll settlement."
        )
        let frozenSubmission = try XCTUnwrap(persistedAdmission?.frozenSubmission,
                                             "Accepted form receipt must be tied to its frozen operation.")
        XCTAssertNotNil(UUID(uuidString: frozenSubmission.operationId), "Frozen form operation ID must be valid.")
        XCTAssertEqual(frozenSubmission.ownerMessageText, "Reviewed form answer")
        let formPosts = StubURLProtocol.requests.filter { $0.0 == "POST" && $0.1.path == "/api/mobile/v1/chat/forms" }
        XCTAssertEqual(formPosts.count, 1, "The accepted form operation must send exactly one POST before polling.")
        let formPost = try XCTUnwrap(formPosts.first, "Expected the one captured form POST.")
        let postedSubmission = try JSONDecoder().decode(CardFormSubmission.self, from: formPost.3)
        XCTAssertEqual(postedSubmission, frozenSubmission, "The single form POST must match the persisted frozen operation.")

        let settlementHeld = try await waitForReplyPollFixture {
            surfaces.finishCount == 1
        }
        try requireReplyPollFixtureStage(settlementHeld, "The accepted card-form poll did not reach held settlement.")
        XCTAssertEqual(StubURLProtocol.urls.filter { $0.path == "/api/mobile/v1/chat/forms" }.count, 1,
                       "The actual AppModel form flow must accept exactly one 202 submission.")
        let formObserverSettled = try await waitForReplyPollFixture {
            model.cardFormTaskStatus(taskID) == "done"
        }
        try requireReplyPollFixtureStage(formObserverSettled,
                                         "The accepted form's nil-token observer must publish its terminal task status.")
        XCTAssertTrue(model.isSettlingOrdinaryTurn,
                      "Card-form polling has no ordinary-turn token but still owns composer settlement.")
        XCTAssertFalse(model.canAdmitOrdinarySend)
        XCTAssertFalse(model.canCancelCurrentSend,
                       "Once terminal status is known, the form poll's local settlement cannot be stopped.")
        XCTAssertTrue(model.messages.contains { $0.id == messageID })

        model.send("This ordinary turn must remain blocked")
        XCTAssertEqual(StubURLProtocol.urls.filter { $0.path == "/api/mobile/v1/chat" }.count, 0,
                       "Tokenless card-form settlement must still guard the ordinary chat POST.")
        XCTAssertFalse(model.canAdmitOrdinarySend)

        surfaces.releaseFinish()
        let ready = try await waitForReplyPollFixture { model.canAdmitOrdinarySend }
        try requireReplyPollFixtureStage(ready, "Releasing tokenless settlement should restore composer readiness.")
    }

    @MainActor
    func testInjectedCardFormSessionRotatesOnlyItsOwnerAndSessionPartition() async throws {
        let storage = AppModelCardFormDraftMemoryStorage()
        let identity = AppModelCardFormSessionIdentityStore(sessionId: "fffffff2-2222-4222-8222-222222222222")
        let session = try CardFormMobileSession(
            serverIdentity: "https://assistant.test",
            ownerId: "owner-a",
            identityStore: identity,
            draftStorage: storage
        )

        try await session.closeAndRotate()

        let rotations = identity.rotationRequests
        XCTAssertEqual(rotations.count, 1)
        XCTAssertEqual(rotations.first?.serverIdentity, "https://assistant.test")
        XCTAssertEqual(rotations.first?.ownerId, "owner-a")
        XCTAssertEqual(rotations.first?.expectedSessionId, "fffffff2-2222-4222-8222-222222222222")
        let cleared = await storage.clearedPartitions()
        XCTAssertEqual(cleared.count, 1)
        XCTAssertEqual(cleared.first?.ownerId, "owner-a")
        XCTAssertEqual(cleared.first?.sessionId, "fffffff2-2222-4222-8222-222222222222")
    }

    @MainActor
    func testStopAfterToolStartsWaitsForTaskStatusAndWarnsEffectsMayRemain() async throws {
        let model = try await notificationModel()
        let working = ChatUpdates(taskStatus: "working", messages: [], refreshed: [], superseded: nil,
            nextCursor: nil, hasMore: false,
            activity: [ToolActivity(toolName: "gmail.send", status: "executing", step: 1)])
        let cancelled = ChatUpdates(taskStatus: "cancelled", messages: [], refreshed: [], superseded: nil,
            nextCursor: nil, hasMore: false, activity: [])
        let taskId = "33333333-3333-4333-8333-333333333333"
        StubURLProtocol.prime([], paths: [
            "/api/mobile/v1/chat": [.taskStream(body: Data("data: [DONE]\n\n".utf8), taskId: taskId)],
            "/api/mobile/v1/chat/status": [
                .delayed(after: 0.08, status: 200, body: try JSONEncoder().encode(working)),
                .success(status: 200, body: try JSONEncoder().encode(cancelled)),
                .success(status: 200, body: try JSONEncoder().encode(cancelled)),
                .success(status: 200, body: try JSONEncoder().encode(cancelled)),
                .success(status: 200, body: try JSONEncoder().encode(cancelled)),
            ],
            "/api/mobile/v1/activity/\(taskId)": [
                .success(status: 200, body: Data(#"{"ok":true,"cancelled":true,"effectStatus":"unknown"}"#.utf8)),
            ],
        ])
        model.send("Stop this turn")
        while !StubURLProtocol.urls.contains(where: { $0.path == "/api/mobile/v1/chat/status" }) {
            await Task.yield()
        }
        let toolDeadline = ContinuousClock.now.advanced(by: .seconds(2))
        while !model.toolActivity.contains(where: { $0.toolName == "gmail.send" }),
              ContinuousClock.now < toolDeadline {
            try await Task.sleep(for: .milliseconds(10))
        }
        XCTAssertEqual(model.toolActivity.first?.toolName, "gmail.send",
                       "Stop is requested only after the task-status feed reports an entered tool handler")
        XCTAssertTrue(model.isSending)

        model.cancelSend()
        XCTAssertTrue(model.isCancellingSend)
        XCTAssertNotEqual(model.activityDetail, "You stopped this turn")
        while !StubURLProtocol.urls.contains(where: { $0.path == "/api/mobile/v1/activity/\(taskId)" }) {
            await Task.yield()
        }
        let settlementDeadline = ContinuousClock.now.advanced(by: .seconds(10))
        while model.activityDetail != "Task cancelled; external effects are not reversed",
              ContinuousClock.now < settlementDeadline {
            try await Task.sleep(for: .milliseconds(10))
        }

        XCTAssertFalse(model.isSending)
        XCTAssertFalse(model.isCancellingSend)
        XCTAssertFalse(model.messages.contains(where: { $0.id.hasPrefix("stream-") }),
            "A terminal cancellation without reply removes the empty provisional row instead of showing a no-reply fallback")
        XCTAssertEqual(StubURLProtocol.urls.first(where: { $0.path == "/api/mobile/v1/activity/\(taskId)" })?.path,
                       "/api/mobile/v1/activity/\(taskId)")
        XCTAssertEqual(model.errorMessage,
                       "The task was cancelled. Any external action already started may still have taken effect.")
        XCTAssertEqual(model.activityDetail, "Task cancelled; external effects are not reversed")
        let body = try XCTUnwrap(StubURLProtocol.bodies.enumerated().first(where: {
            StubURLProtocol.urls[$0.offset].path == "/api/mobile/v1/activity/\(taskId)"
        })?.element)
        XCTAssertEqual(try JSONSerialization.jsonObject(with: body) as? [String: String], ["action": "cancel"])
    }

    @MainActor
    func testTaskAttentionNotificationUsesOnlyApprovalForThatTask() async throws {
        let unrelated = pendingApproval(id: "unrelated", summary: "Approve a different task")
        let matching = pendingApproval(id: "matching", summary: "Review this task")
        let genericBody = "Open the chat to see what needs your attention."
        let scenarios: [(status: String, taskId: String, pending: [PendingApproval], route: AssistantRoute, approvalId: String?, body: String)] = [
            ("waiting_approval", "t-current", [unrelated], .chat, nil, genericBody),
            ("waiting_approval", "t-matching", [unrelated, matching], .approvals, matching.id, "A decision is ready to review."),
            ("waiting_budget", "t-current", [unrelated], .chat, nil, genericBody),
            ("needs_attention", "t-current", [unrelated], .chat, nil, genericBody),
        ]

        for scenario in scenarios {
            let recorder = LocalNotificationRecorder()
            let notificationScheduled = expectation(description: "The \(scenario.status) notification for \(scenario.taskId) is scheduled")
            let model = try await notificationModel(scheduleLocalNotification: { title, body, route, approvalId, agentID, conversationID in
                let scheduled = await recorder.schedule(
                    title: title,
                    body: body,
                    route: route,
                    approvalId: approvalId,
                    agentID: agentID,
                    conversationID: conversationID
                )
                notificationScheduled.fulfill()
                return scheduled
            })
            defer { model.scenePhaseDidChange(.background) }
            let reply = ChatMessage(id: "reply-\(scenario.taskId)", role: .assistant,
                parts: [.init(type: "text", text: "The task needs attention.")],
                metadata: ["taskId": .string(scenario.taskId)])
            let updates = ChatUpdates(taskStatus: scenario.status, messages: [reply], refreshed: [],
                superseded: nil, nextCursor: nil, hasMore: false, activity: [])
            StubURLProtocol.prime([], paths: [
                "/api/mobile/v1/chat": [
                    .taskStream(body: Data("data: [DONE]\n\n".utf8), taskId: scenario.taskId),
                ],
                "/api/mobile/v1/chat/status": [
                    .success(status: 200, body: try JSONEncoder().encode(updates)),
                ],
                "/api/mobile/v1/overview": [
                    .success(status: 200, body: try overviewBody(pending: scenario.pending)),
                ],
                "/api/mobile/v1/workspace": [.success(status: 401, body: Data())],
            ])

            model.send("Continue the task")
            XCTAssertTrue(model.isSending)
            // Register on the main actor before the send task can run. The
            // status poll settles before the overview refresh chooses a route.
            let sendSettled = expectation(description: "The send settles for \(scenario.status), task \(scenario.taskId)")
            withObservationTracking { _ = model.isSending } onChange: { sendSettled.fulfill() }
            await fulfillment(of: [sendSettled, notificationScheduled], timeout: 15, enforceOrder: true)
            XCTAssertFalse(model.isSending)
            XCTAssertTrue(model.messages.contains { $0.id == reply.id })

            let scheduled = try XCTUnwrap(recorder.entries.first,
                "Expected one task attention notification for \(scenario.status), task \(scenario.taskId); sending=\(model.isSending), activity=\(model.activityDetail ?? "none")")
            XCTAssertEqual(recorder.entries.count, 1)
            XCTAssertEqual(scheduled.route, scenario.route)
            XCTAssertEqual(scheduled.approvalId, scenario.approvalId)
            XCTAssertEqual(scheduled.body, scenario.body)
            XCTAssertEqual(scheduled.agentID, notificationOwner)
            XCTAssertEqual(scheduled.conversationID, notificationPrimaryID)
            if scenario.route == .chat {
                XCTAssertEqual(scheduled.title, "Ada needs attention")
                XCTAssertEqual(model.activityDetail, "This task needs attention. Open the chat for details.")
            } else {
                XCTAssertEqual(scheduled.title, "Ada needs you")
                XCTAssertEqual(model.activityDetail, "A decision is ready to review")
            }
        }
    }

    @MainActor
    func testTaskFailureAndAttentionWithoutReplyRemoveOnlyTheEmptyProvisionalRow() async throws {
        let taskId = "33333333-3333-4333-8333-333333333333"
        for status in ["failed", "needs_attention"] {
            let model = try await notificationModel()
            let updates = try JSONEncoder().encode(ChatUpdates(
                taskStatus: status, messages: [], refreshed: [], superseded: nil,
                nextCursor: nil, hasMore: false, activity: []
            ))
            StubURLProtocol.prime([], paths: [
                "/api/mobile/v1/chat": [.taskStream(body: Data("data: [DONE]\n\n".utf8), taskId: taskId)],
                "/api/mobile/v1/chat/status": Array(repeating: .success(status: 200, body: updates), count: 4),
                "/api/mobile/v1/overview": [.success(status: 200, body: try overviewBody(pending: []))],
                "/api/mobile/v1/workspace": [.success(status: 401, body: Data())],
            ])

            model.send("Check a task with no readable reply")
            let deadline = ContinuousClock.now.advanced(by: .seconds(12))
            while model.hasUnresolvedTurn && ContinuousClock.now < deadline {
                try await Task.sleep(for: .milliseconds(10))
            }

            XCTAssertFalse(model.hasUnresolvedTurn, "The \(status) status should settle in the held fixture")
            XCTAssertFalse(model.messages.contains(where: { $0.id.hasPrefix("stream-") }),
                "\(status) with no reply must not leave an empty row that renders ‘No readable reply’")
            XCTAssertNil(model.sendDisplayState)
            XCTAssertFalse(model.errorMessage?.localizedCaseInsensitiveContains("no readable reply") ?? false)
        }
    }

    @MainActor
    func testUnknownChatAdmissionRemovesEmptyPlaceholderButKeepsOriginalTurnFenced() async throws {
        let model = try await notificationModel()
        StubURLProtocol.prime([.failure(URLError(.timedOut))])

        model.send("Keep this uncertain request recoverable")
        let deadline = ContinuousClock.now.advanced(by: .seconds(3))
        while !((model.errorMessage ?? "").localizedCaseInsensitiveContains("outcome is unknown")),
              ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(10))
        }

        XCTAssertTrue(model.hasUnresolvedTurn, "A timeout after POST keeps the same operation unresolved")
        XCTAssertFalse(model.canAdmitOrdinarySend, "Unknown original operations must remain fenced.")
        XCTAssertFalse(model.messages.contains(where: { $0.id.hasPrefix("stream-") }),
            "Unknown admission removes only the empty placeholder, avoiding a false no-reply claim")
        XCTAssertTrue(model.messages.contains(where: {
            $0.role == .user && $0.text == "Keep this uncertain request recoverable"
        }), "The original submitted words remain visible for same-operation recovery")
        let composer = ChatComposerActionPolicy.resolve(
            hasDraft: true,
            canSend: model.canAdmitOrdinarySend,
            isSending: model.isSending,
            canCancel: model.canCancelCurrentSend,
            isCancelling: model.isCancellingSend,
            formAdmissionPending: model.isCardFormAdmissionPending,
            hasUnresolvedTurn: model.hasUnresolvedTurn
        )
        XCTAssertEqual(composer.primary, .send(enabled: false),
                       "The actual model readiness must disable the unresolved-turn composer.")
        XCTAssertTrue(composer.showsSeparateStop,
                      "The unresolved operation still exposes its scoped cancellation action.")
        XCTAssertTrue(composer.separateStopEnabled,
                      "The exact-operation cancellation action remains available while send is disabled.")
        XCTAssertNil(model.sendDisplayState)
        XCTAssertEqual(StubURLProtocol.urls.filter { $0.path == "/api/mobile/v1/chat" }.count, 1)

        model.send("Do not create a second turn")
        XCTAssertEqual(StubURLProtocol.urls.filter { $0.path == "/api/mobile/v1/chat" }.count, 1,
            "An unresolved original operation must block a blind retry")
    }

    @MainActor
    func testDoneTaskWithoutItsOwnReplyNeverUsesAnOlderOrForeignReply() async throws {
        let recorder = LocalNotificationRecorder()
        let model = try await notificationModel(scheduleLocalNotification: { title, body, route, approvalId, agentID, conversationID in
            await recorder.schedule(
                title: title,
                body: body,
                route: route,
                approvalId: approvalId,
                agentID: agentID,
                conversationID: conversationID
            )
        })
        let taskId = "33333333-3333-4333-8333-333333333333"
        let unrelated = ChatMessage(
            id: "reply-from-another-task",
            role: .assistant,
            parts: [.init(type: "text", text: "This is another task's result.")],
            metadata: ["taskId": .string("44444444-4444-4444-8444-444444444444")]
        )
        let intermediateToolRow = ChatMessage(
            id: "tool-only-row-for-current-task",
            role: .assistant,
            parts: [.init(type: "tool-call")],
            metadata: ["taskId": .string(taskId)]
        )
        let unsupportedCardRow = ChatMessage(
            id: "unsupported-card-for-current-task",
            role: .assistant,
            parts: [.init(type: "data-card", data: .object(["kind": .string("unknown-card-kind")]))],
            metadata: ["taskId": .string(taskId)]
        )
        let doneWithoutOwnReply = try JSONEncoder().encode(ChatUpdates(
            taskStatus: "done", messages: [unrelated, intermediateToolRow, unsupportedCardRow], refreshed: [], superseded: nil,
            nextCursor: nil, hasMore: false, activity: []
        ))
        let recorderUnavailable = StubURLProtocol.Outcome.success(status: 401, body: Data())
        StubURLProtocol.prime([], paths: [
            "/api/mobile/v1/chat": [.taskStream(body: Data("data: [DONE]\n\n".utf8), taskId: taskId)],
            "/api/mobile/v1/chat/status": Array(repeating: .success(status: 200, body: doneWithoutOwnReply), count: 4),
            "/api/mobile/v1/overview": [.success(status: 200, body: try overviewBody(pending: []))],
            "/api/mobile/v1/workspace": [recorderUnavailable],
        ])

        model.send("Check the completed task")
        let deadline = ContinuousClock.now.advanced(by: .seconds(8))
        while recorder.entries.isEmpty, ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(10))
        }

        let notification = try XCTUnwrap(recorder.entries.first)
        XCTAssertEqual(notification.title, "Task complete; reply not yet available")
        XCTAssertEqual(notification.body, "Open the conversation to check the task.")
        XCTAssertEqual(model.activityDetail, "This task is marked complete, but its reply has not appeared yet.")
        XCTAssertEqual(model.activityThought, .replyUnavailable)
        XCTAssertEqual(model.errorMessage, "This task is marked complete, but its reply has not appeared yet.")
        XCTAssertFalse(model.isSending)
        XCTAssertFalse(model.messages.contains(where: { $0.id.hasPrefix("stream-") }),
            "Completed without reply removes the empty provisional row")
        XCTAssertTrue(model.messages.contains(where: { $0.id == unrelated.id }))
        XCTAssertTrue(model.messages.contains(where: { $0.id == intermediateToolRow.id }))
        XCTAssertTrue(model.messages.contains(where: { $0.id == unsupportedCardRow.id }))
        XCTAssertNotEqual(notification.body, "Your result is ready.")
    }

    @MainActor
    func testLateExactTaskReplyClearsOnlyItsMissingReplyNotice() async throws {
        let recorder = LocalNotificationRecorder()
        let model = try await notificationModel(scheduleLocalNotification: { title, body, route, approvalId, agentID, conversationID in
            await recorder.schedule(
                title: title,
                body: body,
                route: route,
                approvalId: approvalId,
                agentID: agentID,
                conversationID: conversationID
            )
        })
        let taskId = "33333333-3333-4333-8333-333333333333"
        model.recordCompletedTaskWithoutReply(taskId: taskId)
        model.scenePhaseDidChange(.active)
        defer { model.scenePhaseDidChange(.background) }

        let reply = ChatMessage(
            id: "late-exact-task-reply",
            role: .assistant,
            parts: [.init(type: "text", text: "The completed task result arrived.")],
            metadata: ["taskId": .string(taskId)]
        )
        let response = try JSONEncoder().encode(ChatUpdates(
            taskStatus: "done", messages: [reply], refreshed: [], superseded: nil,
            nextCursor: "late-reply", hasMore: false, activity: []
        ))
        StubURLProtocol.prime([], paths: [
            "/api/mobile/v1/chat/status": [.success(status: 200, body: response)],
        ])

        let changed = await model.refreshIdleConversation()
        XCTAssertEqual(changed, true)
        XCTAssertNil(model.errorMessage, "Only the exact task's newly visible durable reply clears the notice")
        XCTAssertTrue(model.messages.contains(where: { $0.id == reply.id }))
        XCTAssertTrue(recorder.entries.isEmpty)
        XCTAssertNotEqual(model.activityThought, .finished, "Idle reconciliation does not fabricate task completion speech or activity")
    }

    @MainActor
    func testEmptyIdlePollPreservesTranscriptObservationAndStillAdvancesCursor() async throws {
        let model = try await notificationModel()
        model.scenePhaseDidChange(.active)
        defer { model.scenePhaseDidChange(.background) }
        let original = model.messages
        let messagesChanged = NativeObservationSignal()
        withObservationTracking { _ = model.messages } onChange: { messagesChanged.mark() }

        let quiet = ChatUpdates(taskStatus: nil, messages: [], refreshed: [], superseded: nil,
            nextCursor: "quiet-cursor", hasMore: false, activity: [])
        StubURLProtocol.prime([], paths: [
            "/api/mobile/v1/chat/status": [.success(status: 200, body: try JSONEncoder().encode(quiet))]
        ])
        let quietChanged = await model.refreshIdleConversation()
        XCTAssertEqual(quietChanged, false)
        XCTAssertEqual(model.messages, original)
        XCTAssertFalse(messagesChanged.changed, "An empty held poll must not publish an unchanged transcript")

        var refreshed = try XCTUnwrap(original.first)
        refreshed.parts = [.init(type: "text", text: "The existing reply was refreshed")]
        let update = ChatUpdates(taskStatus: nil, messages: [], refreshed: [refreshed], superseded: nil,
            nextCursor: "refresh-cursor", hasMore: false, activity: [])
        StubURLProtocol.prime([], paths: [
            "/api/mobile/v1/chat/status": [.success(status: 200, body: try JSONEncoder().encode(update))]
        ])
        let refreshChanged = await model.refreshIdleConversation()
        XCTAssertEqual(refreshChanged, true)
        XCTAssertTrue(messagesChanged.changed, "A nonempty refresh still publishes its changed message")
        XCTAssertEqual(model.messages.first(where: { $0.id == refreshed.id }), refreshed)
        let statusURL = try XCTUnwrap(StubURLProtocol.urls.first(where: { $0.path == "/api/mobile/v1/chat/status" }))
        let components = try XCTUnwrap(URLComponents(url: statusURL, resolvingAgainstBaseURL: false))
        XCTAssertEqual(components.queryItems?.first(where: { $0.name == "cursor" })?.value, "quiet-cursor",
            "An empty poll still advances the cursor used by the next read")

        let removal = ChatUpdates(taskStatus: nil, messages: [], refreshed: [], superseded: [refreshed.id],
            nextCursor: nil, hasMore: false, activity: [])
        StubURLProtocol.prime([], paths: [
            "/api/mobile/v1/chat/status": [.success(status: 200, body: try JSONEncoder().encode(removal))]
        ])
        let removalChanged = await model.refreshIdleConversation()
        XCTAssertEqual(removalChanged, true)
        XCTAssertFalse(model.messages.contains(where: { $0.id == refreshed.id }),
            "Superseded-only updates must still remove rows when both merge inputs are empty")
    }

    @MainActor
    func testIdleReconciliationIgnoresToolOnlyAndRetractedRepliesAndKeepsNewerErrors() async throws {
        let taskId = "33333333-3333-4333-8333-333333333333"
        let exactReply = ChatMessage(
            id: "late-exact-task-reply",
            role: .assistant,
            parts: [.init(type: "text", text: "The task result arrived.")],
            metadata: ["taskId": .string(taskId)]
        )
        let foreignReply = ChatMessage(
            id: "unrelated-task-reply",
            role: .assistant,
            parts: [.init(type: "text", text: "A different task result arrived.")],
            metadata: ["taskId": .string("44444444-4444-4444-8444-444444444444")]
        )
        let toolOnly = ChatMessage(
            id: "late-tool-only-row",
            role: .assistant,
            parts: [.init(type: "tool-call")],
            metadata: ["taskId": .string(taskId)]
        )
        let alreadyVisibleReply = ChatMessage(
            id: "message-\(notificationPrimaryID)",
            role: .assistant,
            parts: [.init(type: "text", text: "The existing visible result is refreshed with task identity.")],
            metadata: ["taskId": .string(taskId)]
        )
        let cases: [(String, [ChatMessage], [ChatMessage], [String]?, String?, Bool)] = [
            // The bootstrap includes an older visible assistant message. A
            // new tool-only row must not pair with it to announce a reply.
            ("historical-text-plus-tool-only", [toolOnly], [], nil, nil, false),
            ("retracted", [exactReply], [], [exactReply.id], nil, false),
            ("foreign-task", [foreignReply], [], nil, nil, false),
            ("newer-error", [exactReply], [], nil, "A newer connection issue.", false),
            ("refreshed-existing-exact-reply", [], [alreadyVisibleReply], nil, nil, true),
        ]

        for (name, rows, refreshed, superseded, newerError, clearsNotice) in cases {
            let recorder = LocalNotificationRecorder()
            let model = try await notificationModel(scheduleLocalNotification: { title, body, route, approvalId, agentID, conversationID in
                await recorder.schedule(
                    title: title,
                    body: body,
                    route: route,
                    approvalId: approvalId,
                    agentID: agentID,
                    conversationID: conversationID
                )
            })
            model.recordCompletedTaskWithoutReply(taskId: taskId)
            if let newerError { model.errorMessage = newerError }
            model.scenePhaseDidChange(.active)
            let response = try JSONEncoder().encode(ChatUpdates(
                taskStatus: nil, messages: rows, refreshed: refreshed, superseded: superseded,
                nextCursor: name, hasMore: false, activity: []
            ))
            StubURLProtocol.prime([], paths: [
                "/api/mobile/v1/chat/status": [.success(status: 200, body: response)],
            ])

            _ = await model.refreshIdleConversation()
            if let newerError {
                XCTAssertEqual(model.errorMessage, newerError, name)
            } else if clearsNotice {
                XCTAssertNil(model.errorMessage, name)
            } else {
                XCTAssertEqual(model.errorMessage, "This task is marked complete, but its reply has not appeared yet.", name)
            }
            XCTAssertTrue(recorder.entries.isEmpty, "Idle polling must leave reply notifications to the server: \(name)")
            if name == "retracted" {
                XCTAssertFalse(model.messages.contains(where: { $0.id == exactReply.id }))
            }
            model.scenePhaseDidChange(.background)
        }
    }

    @MainActor
    func testLateTaskReplyFromReplacedConnectionCannotClearCurrentNotice() async throws {
        for (serverURL, newOwner) in [("https://candidate.test", notificationOwner), ("https://assistant.test", "new-notification-owner")] {
            let suite = "assistant.late-reply-connection-tests.\(UUID().uuidString)"
            let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
            defer { defaults.removePersistentDomain(forName: suite) }
            // This test replaces a connection, not the owner's notification
            // consent. Pairing must not wait for an OS permission dialog or
            // write a real Keychain token on an unattended test runner.
            defaults.set(true, forKey: "assistant.push-prompted")
            let model = AppModel(apiClient: makeClient(), defaults: defaults,
                                 storeConnectionToken: { _ in })
            model.scenePhaseDidChange(.background)
            StubURLProtocol.primeBootstrap(try notificationBootstrap())
            await model.refreshAll(reportFailure: false)
            XCTAssertNotNil(model.bootstrap)
            let taskId = "33333333-3333-4333-8333-333333333333"
            model.recordCompletedTaskWithoutReply(taskId: taskId)
            model.scenePhaseDidChange(.active)
            let staleReply = ChatMessage(
                id: "late-reply-from-old-connection",
                role: .assistant,
                parts: [.init(type: "text", text: "A delayed old-connection result.")],
                metadata: ["taskId": .string(taskId)]
            )
            let staleResponse = try JSONEncoder().encode(ChatUpdates(
                taskStatus: nil, messages: [staleReply], refreshed: [], superseded: nil,
                nextCursor: "old-connection", hasMore: false, activity: []
            ))
            StubURLProtocol.prime([], paths: [
                "/api/mobile/v1/chat/status": [.held(status: 200, body: staleResponse)],
                "/api/mobile/v1/bootstrap": [.success(status: 200, body: try notificationBootstrap(owner: newOwner))],
                "/api/mobile/v1/overview": [.success(status: 401, body: Data())],
            ])
            let oldReadFinished = expectation(description: "The held old-connection read finishes")
            let oldRead = Task {
                _ = await model.refreshIdleConversation()
                oldReadFinished.fulfill()
            }
            defer {
                StubURLProtocol.releaseHeldResponse(path: "/api/mobile/v1/chat/status")
                oldRead.cancel()
                model.scenePhaseDidChange(.background)
            }
            let deadline = ContinuousClock.now.advanced(by: .seconds(2))
            while !StubURLProtocol.isHoldingResponse(path: "/api/mobile/v1/chat/status"),
                  ContinuousClock.now < deadline { await Task.yield() }
            XCTAssertTrue(StubURLProtocol.isHoldingResponse(path: "/api/mobile/v1/chat/status"))

            let pairingFinished = expectation(description: "The replacement connection is verified")
            var saved: Bool?
            let pairing = Task {
                saved = await model.saveConnection(serverURL: serverURL, token: "replacement-token")
                pairingFinished.fulfill()
            }
            defer { pairing.cancel() }
            await fulfillment(of: [pairingFinished], timeout: 5)
            XCTAssertEqual(saved, true)
            // The authenticated bootstrap replaces the old task notice,
            // while this deliberately rejected supplementary overview
            // publishes a new error for the replacement connection.
            let currentConnectionError = "The access key was not accepted by this Assistant server."
            XCTAssertEqual(model.errorMessage, currentConnectionError)
            StubURLProtocol.releaseHeldResponse(path: "/api/mobile/v1/chat/status")
            await fulfillment(of: [oldReadFinished], timeout: 2)
            XCTAssertFalse(model.messages.contains(where: { $0.id == staleReply.id }))
            XCTAssertEqual(model.errorMessage, currentConnectionError,
                           "The old connection's reply must not clear the replacement connection's error")
            model.scenePhaseDidChange(.background)
        }
    }

    @MainActor
    func testTasklessPollKeepsCurrentProvisionalReplyAcrossAnUnrelatedAnswer() async throws {
        let model = try await notificationModel()
        let statusPath = "/api/mobile/v1/chat/status"
        let chatPath = "/api/mobile/v1/chat"
        let provisionalText = "Partial answer for the current turn"
        let delta = try JSONSerialization.data(withJSONObject: [
            "type": "text-delta", "delta": provisionalText,
        ])
        let other = ChatMessage(id: "other-answer", role: .assistant,
            parts: [.init(type: "text", text: "Answer from the older approved turn")])
        let unrelated = ChatUpdates(taskStatus: nil, messages: [other], refreshed: [], superseded: nil,
            nextCursor: nil, hasMore: false, activity: [])
        StubURLProtocol.prime([], paths: [
            chatPath: [.stream(body: Data("data: \(String(decoding: delta, as: UTF8.self))\n\n".utf8))],
            statusPath: [.success(status: 200, body: try JSONEncoder().encode(unrelated))],
            "/api/mobile/v1/overview": [.success(status: 200, body: try overviewBody(pending: []))],
            "/api/mobile/v1/workspace": [.success(status: 401, body: Data())],
        ])
        model.send("My current request")
        let firstDeadline = ContinuousClock.now.advanced(by: .seconds(3))
        while !model.messages.contains(where: { $0.id.hasPrefix("stream-") && $0.text == provisionalText }),
              ContinuousClock.now < firstDeadline { await Task.yield() }
        XCTAssertTrue(model.messages.contains(where: { $0.id.hasPrefix("stream-") && $0.text == provisionalText }))
        let index = try XCTUnwrap(StubURLProtocol.urls.firstIndex(where: { $0.path == chatPath }))
        let body = try XCTUnwrap(JSONSerialization.jsonObject(with: StubURLProtocol.bodies[index]) as? [String: Any])
        let operationId = try XCTUnwrap(body["clientOperationId"] as? String)
        let current = ChatMessage(id: "current-answer", role: .assistant,
            parts: [.init(type: "text", text: "Matching durable answer")],
            metadata: [
                "taskId": .string("33333333-3333-4333-8333-333333333333"),
                "clientOperationId": .string(operationId),
            ])
        let matching = ChatUpdates(taskStatus: nil, messages: [current], refreshed: [], superseded: nil,
            nextCursor: nil, hasMore: false, activity: [])
        StubURLProtocol.appendOutcome(
            .held(status: 200, body: try JSONEncoder().encode(matching)), path: statusPath
        )
        StubURLProtocol.appendStream(Data("data: [DONE]\n\n".utf8), operationId: operationId)
        let secondDeadline = ContinuousClock.now.advanced(by: .seconds(3))
        while !StubURLProtocol.isHoldingResponse(path: statusPath),
              ContinuousClock.now < secondDeadline { await Task.yield() }
        XCTAssertTrue(StubURLProtocol.isHoldingResponse(path: statusPath))
        XCTAssertTrue(model.isSending)
        XCTAssertTrue(model.messages.contains(where: { $0.id == other.id }))
        XCTAssertTrue(model.messages.contains(where: { $0.id.hasPrefix("stream-") && $0.text == provisionalText }))
        StubURLProtocol.releaseHeldResponse(path: statusPath)

        let settleDeadline = ContinuousClock.now.advanced(by: .seconds(3))
        while model.isSending, ContinuousClock.now < settleDeadline {
            try await Task.sleep(for: .milliseconds(10))
        }
        XCTAssertFalse(model.isSending)
        XCTAssertTrue(model.messages.contains(where: { $0.id == current.id }))
        XCTAssertFalse(model.messages.contains(where: { $0.id.hasPrefix("stream-") }))
    }

    @MainActor
    func testDoneTaskUsesItsMatchingAssistantReply() async throws {
        let recorder = LocalNotificationRecorder()
        var spokenReplies: [ChatMessage] = []
        let model = try await notificationModel(
            enqueueAutomaticSpeech: { spokenReplies.append($0) },
            scheduleLocalNotification: { title, body, route, approvalId, agentID, conversationID in
                await recorder.schedule(
                    title: title,
                    body: body,
                    route: route,
                    approvalId: approvalId,
                    agentID: agentID,
                    conversationID: conversationID
                )
            }
        )
        model.speechAlwaysOn = true
        let taskId = "33333333-3333-4333-8333-333333333333"
        let reply = ChatMessage(
            id: "reply-for-current-task",
            role: .assistant,
            parts: [.init(type: "text", text: "The requested update is ready.")],
            metadata: ["taskId": .string(taskId)]
        )
        let doneWithReply = try JSONEncoder().encode(ChatUpdates(
            taskStatus: "done", messages: [reply], refreshed: [], superseded: nil,
            nextCursor: nil, hasMore: false, activity: []
        ))
        StubURLProtocol.prime([], paths: [
            "/api/mobile/v1/chat": [.taskStream(body: Data("data: [DONE]\n\n".utf8), taskId: taskId)],
            "/api/mobile/v1/chat/status": [.success(status: 200, body: doneWithReply)],
            "/api/mobile/v1/overview": [.success(status: 200, body: try overviewBody(pending: []))],
            "/api/mobile/v1/workspace": [.success(status: 401, body: Data())],
        ])

        model.send("Check the completed task")
        let deadline = ContinuousClock.now.advanced(by: .seconds(5))
        while (model.activityThought != .finished || spokenReplies.isEmpty), ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(10))
        }

        XCTAssertTrue(recorder.entries.isEmpty)
        XCTAssertEqual(model.activityDetail, "Your result is ready")
        XCTAssertEqual(model.activityThought, .finished)
        XCTAssertEqual(spokenReplies.map(\.id), [reply.id])
        XCTAssertEqual(spokenReplies.first?.text, "The requested update is ready.")
    }

    @MainActor
    func testDoneTaskAcceptsARecognizedCardOnlyReply() async throws {
        let recorder = LocalNotificationRecorder()
        let model = try await notificationModel(scheduleLocalNotification: { title, body, route, approvalId, agentID, conversationID in
            await recorder.schedule(
                title: title,
                body: body,
                route: route,
                approvalId: approvalId,
                agentID: agentID,
                conversationID: conversationID
            )
        })
        let taskId = "33333333-3333-4333-8333-333333333333"
        let cardOnlyReply = ChatMessage(
            id: "card-reply-for-current-task",
            role: .assistant,
            parts: [.init(type: "data-card", data: .object([
                "kind": .string("status"),
                "id": .string("status-current-task"),
                "title": .string("Task result"),
                "detail": .string("The result is available."),
            ]))],
            metadata: ["taskId": .string(taskId)]
        )
        let doneWithCard = try JSONEncoder().encode(ChatUpdates(
            taskStatus: "done", messages: [cardOnlyReply], refreshed: [], superseded: nil,
            nextCursor: nil, hasMore: false, activity: []
        ))
        StubURLProtocol.prime([], paths: [
            "/api/mobile/v1/chat": [.taskStream(body: Data("data: [DONE]\n\n".utf8), taskId: taskId)],
            "/api/mobile/v1/chat/status": [.success(status: 200, body: doneWithCard)],
            "/api/mobile/v1/overview": [.success(status: 200, body: try overviewBody(pending: []))],
            "/api/mobile/v1/workspace": [.success(status: 401, body: Data())],
        ])

        model.send("Check the completed task")
        let deadline = ContinuousClock.now.advanced(by: .seconds(5))
        while model.activityThought != .finished, ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(10))
        }

        XCTAssertTrue(recorder.entries.isEmpty)
        XCTAssertEqual(model.activityThought, .finished)
        XCTAssertNotEqual(model.errorMessage, "This task is marked complete, but its reply has not appeared yet.")
    }

    @MainActor
    func testSupersededTaskReplyNoLongerQualifiesAsCurrentResult() async throws {
        let recorder = LocalNotificationRecorder()
        let notificationReady = expectation(description: "The settled task reports its retracted reply")
        let model = try await notificationModel(scheduleLocalNotification: { title, body, route, approvalId, agentID, conversationID in
            let scheduled = await recorder.schedule(
                title: title,
                body: body,
                route: route,
                approvalId: approvalId,
                agentID: agentID,
                conversationID: conversationID
            )
            notificationReady.fulfill()
            return scheduled
        })
        let taskId = "33333333-3333-4333-8333-333333333333"
        let earlyReply = ChatMessage(
            id: "early-reply-retracted-before-done",
            role: .assistant,
            parts: [.init(type: "text", text: "An early result that is later retracted.")],
            metadata: ["taskId": .string(taskId)]
        )
        let running = try JSONEncoder().encode(ChatUpdates(
            taskStatus: "running", messages: [earlyReply], refreshed: [], superseded: nil,
            nextCursor: nil, hasMore: false, activity: []
        ))
        let retractedDone = try JSONEncoder().encode(ChatUpdates(
            taskStatus: "done", messages: [], refreshed: [], superseded: [earlyReply.id],
            nextCursor: nil, hasMore: false, activity: []
        ))
        let doneWithoutReply = try JSONEncoder().encode(ChatUpdates(
            taskStatus: "done", messages: [], refreshed: [], superseded: nil,
            nextCursor: nil, hasMore: false, activity: []
        ))
        StubURLProtocol.prime([], paths: [
            "/api/mobile/v1/chat": [.taskStream(body: Data("data: [DONE]\n\n".utf8), taskId: taskId)],
            "/api/mobile/v1/chat/status": [
                .success(status: 200, body: running),
                .success(status: 200, body: retractedDone),
                .success(status: 200, body: doneWithoutReply),
                .success(status: 200, body: doneWithoutReply),
                .success(status: 200, body: doneWithoutReply),
            ],
            "/api/mobile/v1/overview": [.success(status: 200, body: try overviewBody(pending: []))],
            "/api/mobile/v1/workspace": [.success(status: 401, body: Data())],
        ])

        model.send("Check the completed task")
        // Wake on the settled notification with headroom for simulator
        // scheduling and the production reply-grace polling.
        await fulfillment(of: [notificationReady], timeout: 15)

        let notification = try XCTUnwrap(recorder.entries.first)
        XCTAssertEqual(notification.title, "Task complete; reply not yet available")
        XCTAssertEqual(model.activityThought, .replyUnavailable)
        XCTAssertEqual(model.errorMessage, "This task is marked complete, but its reply has not appeared yet.")
        XCTAssertFalse(model.isSending)
        XCTAssertFalse(model.messages.contains(where: { $0.id == earlyReply.id }))
    }

    @MainActor
    func testUnknownTaskStatusDoesNotSendACompletionNotification() async throws {
        let recorder = LocalNotificationRecorder()
        let model = try await notificationModel(scheduleLocalNotification: { title, body, route, approvalId, agentID, conversationID in
            await recorder.schedule(
                title: title,
                body: body,
                route: route,
                approvalId: approvalId,
                agentID: agentID,
                conversationID: conversationID
            )
        })
        StubURLProtocol.prime([], paths: [
            "/api/mobile/v1/chat": [.stream(body: Data("data: [DONE]\n\n".utf8))],
            // A status GET is retried once, so five failed polls need ten
            // wire outcomes to reach the intended bounded unknown outcome.
            "/api/mobile/v1/chat/status": Array(repeating: .failure(URLError(.timedOut)), count: 10),
        ])

        model.send("Check the task status")
        defer { if model.isSending { model.cancelSend() } }
        guard model.isSending else {
            XCTFail("The fixture must start a send before observing its settlement")
            return
        }
        let sendSettled = expectation(description: "The send stops after the status polls settle")
        withObservationTracking { _ = model.isSending } onChange: { sendSettled.fulfill() }
        // Wait for the model to settle, with headroom for simulator scheduling
        // across the real poll intervals and URLSession retries.
        await fulfillment(of: [sendSettled], timeout: 45)

        XCTAssertFalse(model.isSending)
        let statusMethods = StubURLProtocol.requests
            .filter { $0.1.path == "/api/mobile/v1/chat/status" }
            .map { $0.0 }
        XCTAssertEqual(statusMethods, Array(repeating: "GET", count: 10),
            "Each of five bounded status polls reaches both the original read and its single retry")
        XCTAssertTrue(model.errorMessage?.localizedCaseInsensitiveContains("outcome is unknown") == true)
        XCTAssertNotEqual(model.activityThought, .finished)
        XCTAssertTrue(recorder.entries.isEmpty, "An unknown outcome must not claim that the task result is ready")
    }

    @MainActor
    func testWaitingApprovalActivityCanBeCancelledThroughAppModelCommand() async throws {
        let model = try await notificationModel()
        let item = ActivityItem(
            id: "approval-task-stop-1", type: "chat_turn", status: "waiting_approval",
            title: "Review the transfer", progress: "Waiting for your approval.", trust: "owner",
            spentUsd: "0.01", budgetUsdLimit: "0.50", updatedAt: "2026-10-11T12:00:00Z",
            archivedAt: nil, hasPendingApproval: true
        )
        StubURLProtocol.prime([], paths: [
            "/api/mobile/v1/activity/approval-task-stop-1": [
                .success(status: 200, body: Data(#"{"ok":true}"#.utf8)),
            ],
        ])

        let updated = await model.updateActivity(item, action: "cancel")
        XCTAssertTrue(updated)
        let index = try XCTUnwrap(StubURLProtocol.urls.firstIndex(where: {
            $0.path == "/api/mobile/v1/activity/approval-task-stop-1"
        }))
        XCTAssertEqual(StubURLProtocol.attempts[index], "POST")
        let body = try XCTUnwrap(StubURLProtocol.bodies[index])
        XCTAssertEqual(try JSONSerialization.jsonObject(with: body) as? [String: String], ["action": "cancel"])
    }

    @MainActor
    func testLateTaskCancellationResponseCannotClearNewerTurnOnSuccess() async throws {
        try await assertLateTaskCancellationDoesNotAffectNewerTurn(responseStatus: 200)
    }

    @MainActor
    func testLateTaskCancellationResponseCannotClearNewerTurnOnFailure() async throws {
        try await assertLateTaskCancellationDoesNotAffectNewerTurn(responseStatus: 503)
    }

    @MainActor
    private func assertLateTaskCancellationDoesNotAffectNewerTurn(responseStatus: Int) async throws {
        let surfaces = RecordingAppSystemSurfaces()
        let model = try await notificationModel(systemSurfaces: surfaces)
        var surfaceTimeline: [(uptime: TimeInterval, operation: String)] = []
        surfaces.diagnosticObserver = { operation, thought in
            surfaceTimeline.append((ProcessInfo.processInfo.systemUptime,
                "\(operation); thought=\(String(describing: thought))"))
        }
        defer { surfaces.diagnosticObserver = nil }
        let workingMessage = ChatMessage(id: "old-task-status-message", role: .assistant,
            parts: [.init(type: "text", text: "The earlier task is still working.")])
        let working = ChatUpdates(
            taskStatus: "working", messages: [workingMessage], refreshed: [], superseded: nil,
            nextCursor: nil, hasMore: false, activity: []
        )
        let cancelled = ChatUpdates(
            taskStatus: "cancelled", messages: [workingMessage],
            refreshed: [], superseded: nil, nextCursor: nil, hasMore: false, activity: []
        )
        let workingBody = try JSONEncoder().encode(working)
        let terminalBody = try JSONEncoder().encode(cancelled)
        let cancelBody = responseStatus == 200 ? Data(#"{"ok":true}"#.utf8) : Data()
        StubURLProtocol.prime([], paths: [
            "/api/mobile/v1/chat": [
                .taskStream(body: Data("data: [DONE]\n\n".utf8), taskId: "task-old-stop"),
                .stream(body: Data()),
            ],
            "/api/mobile/v1/chat/status": [
                .delayed(after: 0.08, status: 200, body: workingBody),
                .success(status: 200, body: terminalBody),
                .success(status: 200, body: terminalBody),
                .success(status: 200, body: terminalBody),
                .success(status: 200, body: terminalBody),
            ],
            "/api/mobile/v1/activity/task-old-stop": [
                .held(status: responseStatus, body: cancelBody),
            ],
        ])
        defer { StubURLProtocol.releaseHeldResponse(path: "/api/mobile/v1/activity/task-old-stop") }

        let sendStartedAt = ProcessInfo.processInfo.systemUptime
        func receiptStageDiagnostics() -> String {
            // A startingWork recorder update proves sendMessage returned its parsed receipt.
            // This is a downstream milestone, not a direct timestamp inside the parser.
            let requests = StubURLProtocol.requestTimeline.map {
                "\($0.uptime - sendStartedAt)s: \($0.method) \($0.path)"
            }
            let surfaceEvents = surfaceTimeline.map {
                "\($0.uptime - sendStartedAt)s: \($0.operation)"
            }
            return "elapsed=\(ProcessInfo.processInfo.systemUptime - sendStartedAt)s; "
                + "cancelResponseStatus=\(responseStatus); isSending=\(model.isSending); "
                + "isCancelling=\(model.isCancellingSend); hasError=\(model.errorMessage != nil); "
                + "thought=\(String(describing: model.activityThought)); "
                + "requests=\(requests); surfaces=\(surfaceEvents)"
        }
        model.send("Earlier task")
        let receiptPollDeadline = ContinuousClock.now.advanced(by: .seconds(3))
        while !StubURLProtocol.urls.contains(where: { url in
            guard url.path == "/api/mobile/v1/chat/status",
                  let queryItems = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems else { return false }
            return queryItems.contains { $0.name == "taskId" && $0.value == "task-old-stop" }
        }), ContinuousClock.now < receiptPollDeadline {
            try await Task.sleep(for: .milliseconds(10))
        }
        XCTAssertTrue(StubURLProtocol.urls.contains(where: { url in
            guard url.path == "/api/mobile/v1/chat/status",
                  let queryItems = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems else { return false }
            return queryItems.contains { $0.name == "taskId" && $0.value == "task-old-stop" }
        }), "The durable task receipt is parsed before issuing Stop. \(receiptStageDiagnostics())")
        let workingStatusDeadline = ContinuousClock.now.advanced(by: .seconds(3))
        while !model.messages.contains(where: { $0.id == "old-task-status-message" }),
              ContinuousClock.now < workingStatusDeadline { try await Task.sleep(for: .milliseconds(10)) }
        XCTAssertTrue(model.messages.contains(where: { $0.id == "old-task-status-message" }),
            "Stop starts only after the task receipt and initial working status are observed")

        model.cancelSend()
        let cancelDeadline = ContinuousClock.now.advanced(by: .seconds(2))
        while !StubURLProtocol.isHoldingResponse(path: "/api/mobile/v1/activity/task-old-stop"),
              ContinuousClock.now < cancelDeadline { try await Task.sleep(for: .milliseconds(10)) }
        XCTAssertTrue(StubURLProtocol.isHoldingResponse(path: "/api/mobile/v1/activity/task-old-stop"))

        let terminalDeadline = ContinuousClock.now.advanced(by: .seconds(5))
        while model.isSending, ContinuousClock.now < terminalDeadline { try await Task.sleep(for: .milliseconds(10)) }
        XCTAssertFalse(model.isSending, "Four matching cancelled statuses settle only the earlier task")
        XCTAssertGreaterThanOrEqual(
            StubURLProtocol.urls.filter { $0.path == "/api/mobile/v1/chat/status" }.count, 5
        )

        model.send("Newer task")
        let newerSendDeadline = ContinuousClock.now.advanced(by: .seconds(3))
        while StubURLProtocol.urls.filter({ $0.path == "/api/mobile/v1/chat" }).count < 2,
              ContinuousClock.now < newerSendDeadline {
            if !model.isSending { model.send("Newer task") }
            try await Task.sleep(for: .milliseconds(10))
        }
        XCTAssertEqual(StubURLProtocol.urls.filter { $0.path == "/api/mobile/v1/chat" }.count, 2)
        XCTAssertTrue(model.isSending)
        XCTAssertTrue(StubURLProtocol.isHoldingResponse(path: "/api/mobile/v1/activity/task-old-stop"),
            "The prior task cancellation response is still unreleased as the new turn begins")

        StubURLProtocol.releaseHeldResponse(path: "/api/mobile/v1/activity/task-old-stop")
        let responseDeadline = ContinuousClock.now.advanced(by: .seconds(2))
        while !StubURLProtocol.completedResponsePaths.contains("/api/mobile/v1/activity/task-old-stop"),
              ContinuousClock.now < responseDeadline { try await Task.sleep(for: .milliseconds(10)) }
        XCTAssertTrue(StubURLProtocol.completedResponsePaths.contains("/api/mobile/v1/activity/task-old-stop"))

        XCTAssertTrue(model.isSending, "A late success or failure for the old task cannot settle the newer turn")
        XCTAssertNil(model.errorMessage, "A late failure for the old task cannot replace newer-turn state")
        XCTAssertTrue(model.messages.contains(where: { $0.role == .user && $0.text == "Newer task" }))
        XCTAssertEqual(StubURLProtocol.urls.filter { $0.path == "/api/mobile/v1/activity/task-old-stop" }.count, 1)
        let sends = StubURLProtocol.bodies.enumerated().compactMap { index, body -> [String: Any]? in
            guard StubURLProtocol.urls[index].path == "/api/mobile/v1/chat" else { return nil }
            return try? JSONSerialization.jsonObject(with: body) as? [String: Any]
        }
        XCTAssertEqual(sends.count, 2)
        XCTAssertNotEqual(sends[0]["clientOperationId"] as? String, sends[1]["clientOperationId"] as? String)
        StubURLProtocol.appendStream(Data("data: [DONE]\n\n".utf8))
    }

    @MainActor
    func testComposerKeepsSendSeparateFromStopWhenDraftExists() {
        let activeWithDraft = ChatComposerActionPolicy.resolve(
            hasDraft: true, canSend: false, isSending: true,
            canCancel: true, isCancelling: false, formAdmissionPending: false,
            hasUnresolvedTurn: true
        )
        XCTAssertEqual(activeWithDraft.primary, .send(enabled: false))
        XCTAssertTrue(activeWithDraft.showsSeparateStop)
        XCTAssertTrue(activeWithDraft.separateStopEnabled)
        XCTAssertEqual(
            ChatComposerActionPolicy.followUpDraftNotice(
                hasDraft: true, isSending: true, canCancel: true, isCancelling: false,
                formAdmissionPending: false, hasUnresolvedTurn: true
            ),
            "Your draft stays here. Send it after this turn finishes."
        )

        let stoppingWithDraft = ChatComposerActionPolicy.resolve(
            hasDraft: true, canSend: false, isSending: true,
            canCancel: true, isCancelling: true, formAdmissionPending: false,
            hasUnresolvedTurn: true
        )
        XCTAssertEqual(stoppingWithDraft.primary, .send(enabled: false))
        XCTAssertTrue(stoppingWithDraft.showsSeparateStop)
        XCTAssertFalse(stoppingWithDraft.separateStopEnabled)
        XCTAssertEqual(
            ChatComposerActionPolicy.followUpDraftNotice(
                hasDraft: true, isSending: true, canCancel: true, isCancelling: true,
                formAdmissionPending: false, hasUnresolvedTurn: true
            ),
            "Your draft stays here. Wait for the stop result before sending."
        )

        let activeWithoutDraft = ChatComposerActionPolicy.resolve(
            hasDraft: false, canSend: false, isSending: true,
            canCancel: true, isCancelling: false, formAdmissionPending: false,
            hasUnresolvedTurn: true
        )
        XCTAssertEqual(activeWithoutDraft.primary, .stop)
        XCTAssertFalse(activeWithoutDraft.showsSeparateStop)

        let settlementWithDraft = ChatComposerActionPolicy.resolve(
            hasDraft: true, canSend: false, isSending: false,
            canCancel: false, isCancelling: false, formAdmissionPending: false,
            hasUnresolvedTurn: true
        )
        XCTAssertEqual(settlementWithDraft.primary, .send(enabled: false))
        XCTAssertFalse(settlementWithDraft.showsSeparateStop)
        XCTAssertEqual(
            ChatComposerActionPolicy.followUpDraftNotice(
                hasDraft: true, isSending: false, canCancel: false, isCancelling: false,
                formAdmissionPending: false, hasUnresolvedTurn: true, isSettling: true
            ),
            "Your draft stays here. Finishing this turn before another message can be sent."
        )

        let readyWithDraft = ChatComposerActionPolicy.resolve(
            hasDraft: true, canSend: true, isSending: false,
            canCancel: false, isCancelling: false, formAdmissionPending: false,
            hasUnresolvedTurn: false
        )
        XCTAssertEqual(readyWithDraft.primary, .send(enabled: true))
        XCTAssertFalse(readyWithDraft.showsSeparateStop)
        XCTAssertNil(
            ChatComposerActionPolicy.followUpDraftNotice(
                hasDraft: true, isSending: false, canCancel: false, isCancelling: false,
                formAdmissionPending: false, hasUnresolvedTurn: false
            )
        )

        // A task can remain unresolved after its active-send flag clears, for
        // example while its durable status is being reconciled after reconnect.
        let resumedUnknownWithDraft = ChatComposerActionPolicy.resolve(
            hasDraft: true, canSend: true, isSending: false,
            canCancel: false, isCancelling: false, formAdmissionPending: false,
            hasUnresolvedTurn: true
        )
        XCTAssertEqual(resumedUnknownWithDraft.primary, .send(enabled: false))
        XCTAssertFalse(resumedUnknownWithDraft.showsSeparateStop)
        XCTAssertEqual(
            ChatComposerActionPolicy.followUpDraftNotice(
                hasDraft: true, isSending: false, canCancel: false, isCancelling: false,
                formAdmissionPending: false, hasUnresolvedTurn: true
            ),
            "Your draft stays here. Check the earlier turn before sending."
        )

        // Form admission owns its frozen operation. Even a transiently stale
        // can-cancel flag must not show a Stop control that AppModel will reject.
        let emptyDraftDuringFormAdmission = ChatComposerActionPolicy.resolve(
            hasDraft: false, canSend: false, isSending: true,
            canCancel: true, isCancelling: false, formAdmissionPending: true,
            hasUnresolvedTurn: true
        )
        XCTAssertEqual(emptyDraftDuringFormAdmission.primary, .waiting)
        XCTAssertFalse(emptyDraftDuringFormAdmission.showsSeparateStop)

        let draftDuringFormAdmission = ChatComposerActionPolicy.resolve(
            hasDraft: true, canSend: false, isSending: true,
            canCancel: true, isCancelling: false, formAdmissionPending: true,
            hasUnresolvedTurn: true
        )
        XCTAssertEqual(draftDuringFormAdmission.primary, .send(enabled: false))
        XCTAssertFalse(draftDuringFormAdmission.showsSeparateStop)
        XCTAssertEqual(
            ChatComposerActionPolicy.followUpDraftNotice(
                hasDraft: true, isSending: true, canCancel: true, isCancelling: false,
                formAdmissionPending: true, hasUnresolvedTurn: true
            ),
            "Your draft stays here. The form request is still being sent."
        )
    }

    @MainActor
    func testRetainedFollowUpDraftSurvivesDelayedTerminalTurnAndCanThenSend() async throws {
        // Draft admission does not depend on the simulator's notification
        // service accepting a real notification before the turn can settle.
        let model = try await notificationModel(scheduleLocalNotification: { _, _, _, _, _, _ in true })
        let scope = try XCTUnwrap(model.composerDraftScope)
        let firstTaskId = "33333333-3333-4333-8333-333333333333"
        let secondTaskId = "44444444-4444-4444-8444-444444444444"
        func updates(status: String, reply: String?, cursor: String) throws -> Data {
            let messages = reply.map { [ChatMessage(id: "reply-\(cursor)", role: .assistant,
                parts: [.init(type: "text", text: $0)], metadata: ["taskId": .string(cursor == "first-done" ? firstTaskId : secondTaskId)])] } ?? []
            return try JSONEncoder().encode(ChatUpdates(
                taskStatus: status, messages: messages, refreshed: [], superseded: nil,
                nextCursor: cursor, hasMore: false, activity: []
            ))
        }
        let firstReply = "The first answer is complete."
        let followUp = "Now compare the return options."
        let workspaceUnavailable = StubURLProtocol.Outcome.success(status: 401, body: Data())
        StubURLProtocol.prime([], paths: [
            "/api/mobile/v1/chat": [
                .taskStream(body: Data("data: [DONE]\n\n".utf8), taskId: firstTaskId),
                .taskStream(body: Data("data: [DONE]\n\n".utf8), taskId: secondTaskId),
            ],
            "/api/mobile/v1/chat/status": [
                .success(status: 200, body: try updates(status: "working", reply: nil, cursor: "working")),
                .held(status: 200, body: try updates(status: "done", reply: firstReply, cursor: "first-done")),
                .success(status: 200, body: try updates(status: "done", reply: "The comparison is ready.", cursor: "second-done")),
            ],
            "/api/mobile/v1/overview": [
                .success(status: 200, body: try overviewBody(pending: [])),
                .success(status: 200, body: try overviewBody(pending: [])),
            ],
            "/api/mobile/v1/workspace": [workspaceUnavailable, workspaceUnavailable],
        ])
        defer { StubURLProtocol.releaseHeldResponse(path: "/api/mobile/v1/chat/status") }

        model.saveComposerDraft("", in: scope)
        model.send("Find return flight options")
        let firstStatusDeadline = ContinuousClock.now.advanced(by: .seconds(5))
        while StubURLProtocol.urls.filter({ $0.path == "/api/mobile/v1/chat/status" }).count < 1,
              ContinuousClock.now < firstStatusDeadline {
            await Task.yield()
        }
        XCTAssertTrue(model.isSending)

        model.saveComposerDraft(followUp, in: scope)
        XCTAssertEqual(model.composerDraft(in: scope), followUp)
        model.send(followUp)
        XCTAssertEqual(StubURLProtocol.urls.filter { $0.path == "/api/mobile/v1/chat" }.count, 1,
            "AppModel cannot admit the retained draft while the earlier task is active")

        let heldTerminalDeadline = ContinuousClock.now.advanced(by: .seconds(5))
        while !StubURLProtocol.isHoldingResponse(path: "/api/mobile/v1/chat/status"),
              ContinuousClock.now < heldTerminalDeadline {
            try await Task.sleep(for: .milliseconds(10))
        }
        XCTAssertTrue(StubURLProtocol.isHoldingResponse(path: "/api/mobile/v1/chat/status"),
            "The terminal status response is held until the pending-state assertions complete")
        XCTAssertTrue(model.isSending, "The unresolved turn stays active while its terminal response is held")
        XCTAssertTrue(model.hasUnresolvedTurn)
        XCTAssertEqual(model.composerDraft(in: scope), followUp,
            "Polling and the held terminal response cannot consume the second draft")
        XCTAssertEqual(StubURLProtocol.urls.filter { $0.path == "/api/mobile/v1/chat" }.count, 1,
            "The retained draft cannot start a second task while the first terminal response is held")

        StubURLProtocol.releaseHeldResponse(path: "/api/mobile/v1/chat/status")

        let firstSettlementDeadline = ContinuousClock.now.advanced(by: .seconds(8))
        while model.hasUnresolvedTurn, ContinuousClock.now < firstSettlementDeadline {
            try await Task.sleep(for: .milliseconds(10))
        }
        XCTAssertFalse(model.hasUnresolvedTurn)
        XCTAssertEqual(model.composerDraft(in: scope), followUp)
        XCTAssertTrue(model.messages.contains(where: { $0.role == .assistant && $0.text == firstReply }))
        XCTAssertEqual(model.messages.filter { $0.role == .user && $0.text == "Find return flight options" }.count, 1)

        model.saveComposerDraft("", in: scope)
        model.send(followUp)
        let secondSendDeadline = ContinuousClock.now.advanced(by: .seconds(5))
        while StubURLProtocol.urls.filter({ $0.path == "/api/mobile/v1/chat" }).count < 2,
              ContinuousClock.now < secondSendDeadline {
            await Task.yield()
        }
        XCTAssertEqual(StubURLProtocol.urls.filter { $0.path == "/api/mobile/v1/chat" }.count, 2,
            "The same follow-up becomes admissible once the first task reaches a terminal status")
        let sentBodies = try StubURLProtocol.urls.enumerated().compactMap { index, url -> [String: Any]? in
            guard url.path == "/api/mobile/v1/chat" else { return nil }
            return try JSONSerialization.jsonObject(with: StubURLProtocol.bodies[index]) as? [String: Any]
        }
        let sentTexts = sentBodies.compactMap { body -> String? in
            let messages = body["messages"] as? [[String: Any]]
            let parts = messages?.first?["parts"] as? [[String: Any]]
            return parts?.first?["text"] as? String
        }
        XCTAssertEqual(sentTexts, ["Find return flight options", followUp])

        let secondSettlementDeadline = ContinuousClock.now.advanced(by: .seconds(8))
        while model.hasUnresolvedTurn, ContinuousClock.now < secondSettlementDeadline {
            try await Task.sleep(for: .milliseconds(10))
        }
        XCTAssertFalse(model.hasUnresolvedTurn)
        XCTAssertTrue(model.messages.contains(where: { $0.role == .assistant && $0.text == "The comparison is ready." }))
        XCTAssertEqual(model.messages.filter { $0.role == .user && $0.text == followUp }.count, 1)
    }

    @MainActor
    func testStopBeforeTaskReceiptCancelsExactOperationAndIgnoresLateStream() async throws {
        let model = try await notificationModel()
        StubURLProtocol.prime([], paths: [
            "/api/mobile/v1/chat": [.stream(body: Data())],
            "/api/mobile/v1/chat/cancel": [.operationCancellation(status: 200, outcome: "cancelled_before_admission")],
        ])
        model.send("A request whose receipt is delayed")
        XCTAssertEqual(model.sendDisplayState?.phase, .sending)
        while !StubURLProtocol.urls.contains(where: { $0.path == "/api/mobile/v1/chat" }) { await Task.yield() }
        let acceptedDeadline = ContinuousClock.now.advanced(by: .seconds(2))
        while model.sendDisplayState?.phase != .working && ContinuousClock.now < acceptedDeadline {
            await Task.yield()
        }
        XCTAssertEqual(model.sendDisplayState?.phase, .working,
            "A validated response header, rather than waiting for body completion, advances the status")
        let sendBody = try XCTUnwrap(StubURLProtocol.bodies.first)
        let send = try XCTUnwrap(JSONSerialization.jsonObject(with: sendBody) as? [String: Any])
        let operationId = try XCTUnwrap(send["clientOperationId"] as? String)
        let conversationId = try XCTUnwrap(send["conversationId"] as? String)
        let scope = try XCTUnwrap(model.composerDraftScope)
        model.saveComposerDraft("Follow up about the return flight", in: scope)

        model.cancelSend()
        XCTAssertEqual(model.sendDisplayState?.phase, .stopping,
            "Stop changes the same pending row to Stopping until the matching receipt settles")
        while !StubURLProtocol.urls.contains(where: { $0.path == "/api/mobile/v1/chat/cancel" }) { await Task.yield() }
        let cancelIndex = try XCTUnwrap(StubURLProtocol.urls.firstIndex(where: { $0.path == "/api/mobile/v1/chat/cancel" }))
        let cancel = try XCTUnwrap(JSONSerialization.jsonObject(with: StubURLProtocol.bodies[cancelIndex]) as? [String: String])
        XCTAssertEqual(cancel["conversationId"], conversationId)
        XCTAssertEqual(cancel["clientOperationId"], operationId)

        let settlementDeadline = ContinuousClock.now.advanced(by: .seconds(3))
        while model.isSending, ContinuousClock.now < settlementDeadline { try await Task.sleep(for: .milliseconds(10)) }
        XCTAssertFalse(model.isSending)
        XCTAssertNil(model.sendDisplayState, "A confirmed pre-admission cancellation removes its transient phase")
        XCTAssertFalse(model.messages.contains(where: { $0.role == .user && $0.text == "A request whose receipt is delayed" }))
        XCTAssertEqual(model.restoreFailedDraft(), "A request whose receipt is delayed")
        XCTAssertEqual(model.composerDraft(in: scope), "Follow up about the return flight")
        XCTAssertEqual(StubURLProtocol.urls.filter { $0.path == "/api/mobile/v1/chat" }.count, 1)
        XCTAssertEqual(StubURLProtocol.urls.filter { $0.path == "/api/mobile/v1/chat/cancel" }.count, 1)

        let late = try JSONSerialization.data(withJSONObject: ["type": "text-delta", "delta": "late response must be ignored"])
        StubURLProtocol.appendStream(Data("data: \(String(decoding: late, as: UTF8.self))\n\n".utf8))
        StubURLProtocol.appendStream(Data("data: [DONE]\n\n".utf8))
        try await Task.sleep(for: .milliseconds(30))
        XCTAssertFalse(model.messages.contains(where: { $0.text.contains("late response must be ignored") }))
    }

    @MainActor
    func testTerminalOperationCancellationUnblocksHeldStreamAndFencesLateCallback() async throws {
        let model = try await notificationModel()
        let cancelledTaskId = "33333333-3333-4333-8333-333333333333"
        let initialDelta = try JSONSerialization.data(withJSONObject: [
            "type": "text-delta", "delta": "Partial response before stop",
        ])
        let partialFrame = Data("data: \(String(decoding: initialDelta, as: UTF8.self))\n\n".utf8)
        StubURLProtocol.prime([], paths: [
            "/api/mobile/v1/chat": [
                .stream(body: partialFrame),
                .stream(body: Data()),
            ],
            "/api/mobile/v1/chat/cancel": [
                .terminalOperationCancellation(status: 200, outcome: "cancelled",
                    taskId: cancelledTaskId, taskStatus: "cancelled", transitioned: true),
            ],
        ])

        model.send("Older turn with a held stream")
        while !StubURLProtocol.urls.contains(where: { $0.path == "/api/mobile/v1/chat" }) { await Task.yield() }
        let partialDeadline = ContinuousClock.now.advanced(by: .seconds(2))
        while model.messages.last?.text != "Partial response before stop",
              ContinuousClock.now < partialDeadline { await Task.yield() }
        XCTAssertEqual(model.messages.last?.text, "Partial response before stop")
        let firstSend = try XCTUnwrap(JSONSerialization.jsonObject(with: StubURLProtocol.bodies[0]) as? [String: Any])
        let firstOperationId = try XCTUnwrap(firstSend["clientOperationId"] as? String)

        model.cancelSend()
        XCTAssertEqual(model.sendDisplayState?.phase, .stopping)
        let cancelDeadline = ContinuousClock.now.advanced(by: .seconds(2))
        while !StubURLProtocol.urls.contains(where: { $0.path == "/api/mobile/v1/chat/cancel" }),
              ContinuousClock.now < cancelDeadline { await Task.yield() }
        let settleDeadline = ContinuousClock.now.advanced(by: .seconds(2))
        while model.isSending, ContinuousClock.now < settleDeadline { try await Task.sleep(for: .milliseconds(10)) }

        XCTAssertFalse(model.isSending, "A terminal cancellation receipt settles without waiting for the SSE stream to close")
        XCTAssertFalse(model.isCancellingSend)
        XCTAssertTrue(model.messages.contains(where: { $0.role == .user && $0.text == "Older turn with a held stream" }))
        XCTAssertTrue(model.messages.contains(where: { $0.id.hasPrefix("stream-") && $0.text == "Partial response before stop" }),
            "Confirmed stop keeps already visible partial assistant text")
        XCTAssertNil(model.sendDisplayState, "A matching terminal receipt resolves Stopping while retaining the partial text")
        XCTAssertTrue(model.errorMessage?.contains("external action already started") == true)

        model.send("Newer turn")
        XCTAssertEqual(model.sendDisplayState?.phase, .sending)
        let secondSendDeadline = ContinuousClock.now.advanced(by: .seconds(2))
        while StubURLProtocol.urls.filter({ $0.path == "/api/mobile/v1/chat" }).count < 2,
              ContinuousClock.now < secondSendDeadline { await Task.yield() }
        XCTAssertTrue(model.isSending)
        XCTAssertTrue(model.messages.contains(where: { $0.role == .user && $0.text == "Newer turn" }))
        let secondChatIndex = try XCTUnwrap(StubURLProtocol.urls.indices.first(where: {
            StubURLProtocol.urls[$0].path == "/api/mobile/v1/chat" && $0 > 0
        }))
        let secondSend = try XCTUnwrap(JSONSerialization.jsonObject(with: StubURLProtocol.bodies[secondChatIndex]) as? [String: Any])
        XCTAssertNotEqual(firstOperationId, secondSend["clientOperationId"] as? String)

        let lateDelta = try JSONSerialization.data(withJSONObject: [
            "type": "text-delta", "delta": "late output from the cancelled operation",
        ])
        StubURLProtocol.appendStream(
            Data("data: \(String(decoding: lateDelta, as: UTF8.self))\n\n".utf8),
            operationId: firstOperationId
        )
        try await Task.sleep(for: .milliseconds(30))
        XCTAssertTrue(model.isSending, "The old stream callback cannot settle the newer operation")
        XCTAssertFalse(model.messages.contains(where: { $0.text.contains("late output from the cancelled operation") }))
        XCTAssertEqual(model.sendDisplayState?.phase, .working,
            "A late callback from the cancelled turn cannot change the newer turn's phase")
        XCTAssertTrue(model.messages.contains(where: { $0.role == .user && $0.text == "Newer turn" }))
        XCTAssertEqual(StubURLProtocol.urls.filter { $0.path == "/api/mobile/v1/chat/cancel" }.count, 1,
                       "A terminal receipt must not trigger duplicate polling or cancellation")
        StubURLProtocol.appendStream(Data("data: [DONE]\n\n".utf8), operationId: try XCTUnwrap(secondSend["clientOperationId"] as? String))
    }

    @MainActor
    func testTerminalStopRetainsStructuredOnlyStreamCue() async throws {
        let model = try await notificationModel()
        let taskId = "33333333-3333-4333-8333-333333333333"
        let cardPart = RichMessageFixture.generated()
        let encodedCard = try JSONEncoder().encode(cardPart)
        let cardObject = try XCTUnwrap(JSONSerialization.jsonObject(with: encodedCard) as? [String: Any])
        let payload = try JSONSerialization.data(withJSONObject: [
            "type": "data-card", "data": try XCTUnwrap(cardObject["data"]),
        ])
        let cardFrame = Data("data: \(String(decoding: payload, as: UTF8.self))\n\n".utf8)
        StubURLProtocol.prime([], paths: [
            "/api/mobile/v1/chat": [.stream(body: cardFrame)],
            "/api/mobile/v1/chat/cancel": [
                .terminalOperationCancellation(status: 200, outcome: "cancelled",
                    taskId: taskId, taskStatus: "cancelled", transitioned: true),
            ],
        ])

        model.send("Stop after the structured result arrives")
        let streamID = try XCTUnwrap(model.messages.last?.id)
        let postDeadline = ContinuousClock.now.advanced(by: .seconds(3))
        while !StubURLProtocol.urls.contains(where: { $0.path == "/api/mobile/v1/chat" }),
              ContinuousClock.now < postDeadline { await Task.yield() }
        let cueDeadline = ContinuousClock.now.advanced(by: .seconds(3))
        while !((model.messages.first(where: { $0.id == streamID })?.parts.contains(where: { $0.type == "data-card" })) ?? false),
              ContinuousClock.now < cueDeadline {
            try await Task.sleep(for: .milliseconds(10))
        }
        XCTAssertEqual(model.sendDisplayState?.phase, .working)

        model.cancelSend()
        XCTAssertEqual(model.sendDisplayState?.phase, .stopping)
        let settlementDeadline = ContinuousClock.now.advanced(by: .seconds(3))
        while model.hasUnresolvedTurn && ContinuousClock.now < settlementDeadline {
            try await Task.sleep(for: .milliseconds(10))
        }

        XCTAssertFalse(model.hasUnresolvedTurn)
        let retainedStream = try XCTUnwrap(model.messages.first(where: { $0.id == streamID }))
        XCTAssertTrue(retainedStream.parts.contains(where: { $0.type == "data-card" }),
            "Terminal cancellation must not treat a structured-only cue as an empty text row")
        XCTAssertNil(model.sendDisplayState)
    }

    func testChatOperationKeepsTheExactFrozenRequestBytes() async throws {
        let testToken = "frozen-chat-request-test"
        let client = makeClient(clientID: "33333333-3333-4333-8333-333333333333", token: testToken)
        let conversationId = "11111111-1111-4111-8111-111111111111"
        let operationId = "22222222-2222-4222-8222-222222222222"
        let body = try client.encodeChatRequest(
            conversationId: conversationId,
            text: "Do not rebuild this payload after an unknown result",
            clientOperationId: operationId,
            autonomous: false,
            force: false,
            spoken: false,
            clientMessageId: "44444444-4444-4444-8444-444444444444"
        )
        StubURLProtocol.prime([], tokens: ["Bearer \(testToken)": [.stream(body: Data())]])
        let send = Task {
            try await client.sendMessage(
                conversationId: conversationId,
                text: "Do not rebuild this payload after an unknown result",
                clientOperationId: operationId,
                autonomous: false,
                encodedRequestBody: body,
                onDelta: { _ in },
                onCue: { _ in }
            )
        }
        let authorization = "Bearer \(testToken)"
        let streamDeadline = ContinuousClock.now.advanced(by: .seconds(2))
        while !StubURLProtocol.isStreamReady(operationId: operationId, authorization: authorization),
              ContinuousClock.now < streamDeadline {
            try await Task.sleep(for: .milliseconds(10))
        }
        guard StubURLProtocol.isStreamReady(operationId: operationId, authorization: authorization) else {
            send.cancel()
            StubURLProtocol.cancelStream(operationId: operationId, authorization: authorization)
            _ = try? await send.value
            XCTFail("The exact operation stream did not become ready")
            return
        }
        let chatRequests = StubURLProtocol.requests.filter {
            $0.1.path == "/api/mobile/v1/chat"
                && $0.2.first(where: { $0.key.caseInsensitiveCompare("authorization") == .orderedSame })?.value == "Bearer \(testToken)"
        }
        XCTAssertEqual(chatRequests.count, 1, "This frozen operation is sent once")
        XCTAssertEqual(chatRequests.first?.3, body)
        StubURLProtocol.appendStream(
            Data("data: [DONE]\n\n".utf8), operationId: operationId, authorization: authorization
        )
        let receipt = try await send.value
        XCTAssertNil(receipt.taskId)
    }

    func testAPIClientConsumesWholeInitialTextDeltaDeliveredInline() async throws {
        let token = "initial-inline-delta-test"
        let clientID = "33333333-3333-4333-8333-333333333333"
        let conversationID = "11111111-1111-4111-8111-111111111111"
        let operationID = "22222222-2222-4222-8222-222222222222"
        let expectedDelta = "First words.\n"
        let payload = try JSONSerialization.data(withJSONObject: [
            "type": "text-delta", "delta": expectedDelta,
        ])
        let initialFrame = Data("data: \(String(decoding: payload, as: UTF8.self))\n\n".utf8)
        StubURLProtocol.prime([], tokens: ["Bearer \(token)": [.stream(body: initialFrame)]])

        let client = makeClient(clientID: clientID, token: token)
        let recorder = StreamTextDeltaRecorder()
        let lifecycle = StreamLifecycleRecorder()
        let send = Task {
            try await client.sendMessage(
                conversationId: conversationID,
                text: "Read the initial streamed words",
                clientOperationId: operationID,
                autonomous: false,
                onDelta: {
                    await lifecycle.append("delta")
                    await recorder.append($0)
                },
                onCue: { _ in },
                onAccepted: { receipt in
                    XCTAssertEqual(receipt.conversationId, conversationID)
                    await lifecycle.append("accepted")
                }
            )
        }

        let authorization = "Bearer \(token)"
        defer {
            send.cancel()
            StubURLProtocol.cancelStream(operationId: operationID, authorization: authorization)
        }
        let deadline = ContinuousClock.now.advanced(by: .seconds(3))
        var ready = false
        var received = await recorder.snapshot()
        while (!ready || received != [expectedDelta]), ContinuousClock.now < deadline {
            ready = StubURLProtocol.isStreamReady(operationId: operationID, authorization: authorization)
            received = await recorder.snapshot()
            if !ready || received != [expectedDelta] {
                try await Task.sleep(for: .milliseconds(10))
            }
        }

        XCTAssertTrue(ready, "The POST's initial inline body must reach the ready stream")
        guard ready else {
            send.cancel()
            StubURLProtocol.cancelStream(operationId: operationID, authorization: authorization)
            _ = try? await send.value
            XCTFail("The initial inline stream did not become ready")
            return
        }
        XCTAssertEqual(received, [expectedDelta], "APIClient must parse and consume the initial text event before stream completion")
        let lifecycleEvents = await lifecycle.snapshot()
        XCTAssertEqual(lifecycleEvents, ["accepted", "delta"],
            "A validated response is observable before the client consumes its first SSE text event")
        let request = try XCTUnwrap(StubURLProtocol.requests.first { $0.1.path == "/api/mobile/v1/chat" })
        XCTAssertEqual(request.0, "POST")
        XCTAssertEqual(
            request.2.first { $0.key.caseInsensitiveCompare("authorization") == .orderedSame }?.value,
            authorization
        )
        let requestBody = try XCTUnwrap(JSONSerialization.jsonObject(with: request.3) as? [String: Any])
        XCTAssertEqual(requestBody["clientId"] as? String, clientID)
        XCTAssertEqual(requestBody["conversationId"] as? String, conversationID)
        XCTAssertEqual(requestBody["clientOperationId"] as? String, operationID)
        let sentMessages = try XCTUnwrap(requestBody["messages"] as? [[String: Any]])
        let sentParts = try XCTUnwrap(sentMessages.first?["parts"] as? [[String: Any]])
        XCTAssertEqual(sentParts.first?["text"] as? String, "Read the initial streamed words")

        StubURLProtocol.appendStream(
            Data("data: [DONE]\n\n".utf8), operationId: operationID, authorization: authorization
        )
        let receipt = try await send.value
        XCTAssertNil(receipt.taskId)
        XCTAssertEqual(receipt.conversationId, conversationID)
    }

    func testAPIClientReassemblesInitialTextDeltaAcrossUtf8ByteBoundary() async throws {
        let token = "initial-fragmented-delta-test"
        let conversationID = "11111111-1111-4111-8111-111111111111"
        let operationID = "22222222-2222-4222-8222-222222222222"
        let expectedDelta = "café"
        let frame = Data("data: {\"type\":\"text-delta\",\"delta\":\"café\"}\n\n".utf8)
        let accentBytes = Data([0xc3, 0xa9])
        guard let accentRange = frame.range(of: accentBytes) else {
            XCTFail("The initial SSE frame must include the raw UTF-8 bytes for é")
            return
        }
        let splitIndex = frame.distance(from: frame.startIndex, to: accentRange.lowerBound) + 1
        let initialFragment = Data(frame.prefix(splitIndex))
        let remainingFragment = Data(frame.suffix(frame.count - splitIndex))
        XCTAssertEqual(Array(initialFragment.suffix(1)), [UInt8(0xc3)])
        XCTAssertEqual(Array(remainingFragment.prefix(1)), [UInt8(0xa9)])
        StubURLProtocol.prime([], tokens: ["Bearer \(token)": [.stream(body: initialFragment)]])

        let client = makeClient(token: token)
        let recorder = StreamTextDeltaRecorder()
        let send = Task {
            try await client.sendMessage(
                conversationId: conversationID,
                text: "Read a fragmented initial event",
                clientOperationId: operationID,
                autonomous: false,
                onDelta: { await recorder.append($0) },
                onCue: { _ in }
            )
        }

        let authorization = "Bearer \(token)"
        defer {
            send.cancel()
            StubURLProtocol.cancelStream(operationId: operationID, authorization: authorization)
        }
        let deadline = ContinuousClock.now.advanced(by: .seconds(3))
        var ready = false
        while !ready, ContinuousClock.now < deadline {
            ready = StubURLProtocol.isStreamReady(operationId: operationID, authorization: authorization)
            if !ready { try await Task.sleep(for: .milliseconds(10)) }
        }
        XCTAssertTrue(ready, "The initial fragment must be delivered before the remainder is appended")
        guard ready else {
            send.cancel()
            StubURLProtocol.cancelStream(operationId: operationID, authorization: authorization)
            _ = try? await send.value
            XCTFail("The fragmented initial stream did not become ready")
            return
        }
        let beforeRemainder = await recorder.snapshot()
        XCTAssertTrue(beforeRemainder.isEmpty, "An incomplete UTF-8 SSE event must not emit partial text")

        StubURLProtocol.appendStream(
            remainingFragment, operationId: operationID, authorization: authorization
        )
        let request = try XCTUnwrap(StubURLProtocol.requests.first { $0.1.path == "/api/mobile/v1/chat" })
        XCTAssertEqual(request.0, "POST")
        XCTAssertEqual(
            request.2.first { $0.key.caseInsensitiveCompare("authorization") == .orderedSame }?.value,
            authorization
        )
        let requestBody = try XCTUnwrap(JSONSerialization.jsonObject(with: request.3) as? [String: Any])
        XCTAssertEqual(requestBody["conversationId"] as? String, conversationID)
        XCTAssertEqual(requestBody["clientOperationId"] as? String, operationID)
        let sentMessages = try XCTUnwrap(requestBody["messages"] as? [[String: Any]])
        let sentParts = try XCTUnwrap(sentMessages.first?["parts"] as? [[String: Any]])
        XCTAssertEqual(sentParts.first?["text"] as? String, "Read a fragmented initial event")
        var received = await recorder.snapshot()
        while received != [expectedDelta], ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(10))
            received = await recorder.snapshot()
        }
        XCTAssertEqual(received, [expectedDelta], "The actual APIClient parser must reassemble a split UTF-8 text delta")

        StubURLProtocol.appendStream(
            Data("data: [DONE]\n\n".utf8), operationId: operationID, authorization: authorization
        )
        let receipt = try await send.value
        XCTAssertNil(receipt.taskId)
        XCTAssertEqual(receipt.conversationId, conversationID)
    }

    func testOperationCancellationValidatesIdentityAndTreatsUnknownAsUnknown() async throws {
        let conversationId = "11111111-1111-4111-8111-111111111111"
        let operationId = "22222222-2222-4222-8222-222222222222"
        let receipt = #"{"ok":false,"outcome":"unknown","conversationId":"11111111-1111-4111-8111-111111111111","clientOperationId":"22222222-2222-4222-8222-222222222222","taskId":null,"effectStatus":"unknown","code":"cancellation_unconfirmed"}"#
        StubURLProtocol.prime([], paths: ["/api/mobile/v1/chat/cancel": [.success(status: 503, body: Data(receipt.utf8))]])
        let result = try await makeClient().cancelChatOperation(conversationId: conversationId, clientOperationId: operationId)
        XCTAssertEqual(result.outcome, .unknown)
        XCTAssertEqual(StubURLProtocol.urls.first?.path, "/api/mobile/v1/chat/cancel")
        let payload = try XCTUnwrap(JSONSerialization.jsonObject(with: XCTUnwrap(StubURLProtocol.bodies.first)) as? [String: String])
        XCTAssertEqual(payload, ["conversationId": conversationId, "clientOperationId": operationId])
    }

    func testOperationCancellationRejectsContradictoryTaskStatus() async throws {
        let response = #"{"ok":true,"outcome":"cancelled","conversationId":"11111111-1111-4111-8111-111111111111","clientOperationId":"22222222-2222-4222-8222-222222222222","taskId":"33333333-3333-4333-8333-333333333333","taskStatus":"done","transitioned":true,"effectStatus":"unknown"}"#
        StubURLProtocol.prime([], paths: [
            "/api/mobile/v1/chat/cancel": [.success(status: 200, body: Data(response.utf8))],
        ])
        do {
            _ = try await makeClient().cancelChatOperation(
                conversationId: "11111111-1111-4111-8111-111111111111",
                clientOperationId: "22222222-2222-4222-8222-222222222222"
            )
            XCTFail("A cancelled outcome must carry the matching cancelled task status")
        } catch APIError.invalidResponse {
            // Expected: contradictory terminal fields cannot settle an operation.
        }
    }

    func testOperationCancellationAcceptsOnlyKnownTerminalStatusPairs() async throws {
        let cases = [
            ("cancelled", "cancelled"),
            ("already_cancelled", "cancelled"),
            ("already_terminal", "done"),
            ("already_terminal", "failed"),
        ]
        for (outcome, taskStatus) in cases {
            StubURLProtocol.prime([], paths: [
                "/api/mobile/v1/chat/cancel": [
                    .terminalOperationCancellation(status: 200, outcome: outcome,
                        taskId: "33333333-3333-4333-8333-333333333333", taskStatus: taskStatus,
                        transitioned: outcome == "cancelled"),
                ],
            ])
            let receipt = try await makeClient().cancelChatOperation(
                conversationId: "11111111-1111-4111-8111-111111111111",
                clientOperationId: "22222222-2222-4222-8222-222222222222"
            )
            XCTAssertEqual(receipt.outcome.rawValue, outcome)
            XCTAssertEqual(receipt.taskStatus, taskStatus)
            XCTAssertEqual(receipt.transitioned, outcome == "cancelled")
        }
    }

    func testOperationCancellationRejectsMissingOrContradictoryTransitionFlags() async throws {
        let cases: [(String, String, Bool?)] = [
            ("cancelled", "cancelled", nil),
            ("cancelled", "cancelled", false),
            ("already_cancelled", "cancelled", true),
            ("already_terminal", "done", true),
        ]
        for (outcome, taskStatus, transitioned) in cases {
            StubURLProtocol.prime([], paths: [
                "/api/mobile/v1/chat/cancel": [
                    .terminalOperationCancellation(status: 200, outcome: outcome,
                        taskId: "33333333-3333-4333-8333-333333333333", taskStatus: taskStatus,
                        transitioned: transitioned),
                ],
            ])
            do {
                _ = try await makeClient().cancelChatOperation(
                    conversationId: "11111111-1111-4111-8111-111111111111",
                    clientOperationId: "22222222-2222-4222-8222-222222222222"
                )
                XCTFail("Contradictory or missing transition state must leave the cancellation unconfirmed")
            } catch APIError.invalidResponse {
                // Expected: status and transition must describe the same server result.
            }
        }
    }

    func testPreAdmissionCancellationAcceptsEitherTransitionValueForReplay() async throws {
        for transitioned in [false, true] {
            let body = try JSONSerialization.data(withJSONObject: [
                "ok": true,
                "outcome": "cancelled_before_admission",
                "conversationId": "11111111-1111-4111-8111-111111111111",
                "clientOperationId": "22222222-2222-4222-8222-222222222222",
                "taskId": NSNull(),
                "transitioned": transitioned,
                "effectStatus": "not_started",
            ] as [String: Any])
            StubURLProtocol.prime([], paths: [
                "/api/mobile/v1/chat/cancel": [.success(status: 200, body: body)],
            ])
            let receipt = try await makeClient().cancelChatOperation(
                conversationId: "11111111-1111-4111-8111-111111111111",
                clientOperationId: "22222222-2222-4222-8222-222222222222"
            )
            XCTAssertEqual(receipt.outcome, .cancelledBeforeAdmission)
            XCTAssertEqual(receipt.transitioned, transitioned)
        }
    }

    @MainActor
    func testLateOperationCancellationCannotClearANewerSameConversationTurn() async throws {
        let model = try await notificationModel()
        StubURLProtocol.prime([], paths: [
            "/api/mobile/v1/chat": [
                .delayedChatCancelledBeforeAdmission(after: 0.18),
                .stream(body: Data()),
            ],
            "/api/mobile/v1/chat/cancel": [
                .delayedOperationCancellation(after: 0.75, status: 200, outcome: "cancelled_before_admission"),
            ],
        ])
        model.send("Older operation")
        while !StubURLProtocol.urls.contains(where: { $0.path == "/api/mobile/v1/chat" }) { await Task.yield() }
        model.cancelSend()
        while !StubURLProtocol.urls.contains(where: { $0.path == "/api/mobile/v1/chat/cancel" }) { await Task.yield() }

        let oldSettlementDeadline = ContinuousClock.now.advanced(by: .seconds(3))
        while model.isSending, ContinuousClock.now < oldSettlementDeadline { try await Task.sleep(for: .milliseconds(10)) }
        XCTAssertFalse(model.isSending, "The chat POST's exact cancellation-before-admission receipt settles only the older turn")
        model.send("Newer operation")
        let secondSendDeadline = ContinuousClock.now.advanced(by: .seconds(2))
        while StubURLProtocol.urls.filter({ $0.path == "/api/mobile/v1/chat" }).count < 2,
              ContinuousClock.now < secondSendDeadline { await Task.yield() }
        XCTAssertEqual(StubURLProtocol.urls.filter { $0.path == "/api/mobile/v1/chat" }.count, 2)

        try await Task.sleep(for: .milliseconds(850))
        XCTAssertTrue(model.isSending, "The delayed cancellation receipt for the old token cannot settle the newer turn")
        XCTAssertTrue(model.messages.contains(where: { $0.role == .user && $0.text == "Newer operation" }))
        let sends = StubURLProtocol.bodies.enumerated().compactMap { index, body -> [String: Any]? in
            guard StubURLProtocol.urls[index].path == "/api/mobile/v1/chat" else { return nil }
            return try? JSONSerialization.jsonObject(with: body) as? [String: Any]
        }
        XCTAssertEqual(sends.count, 2)
        XCTAssertNotEqual(sends[0]["clientOperationId"] as? String, sends[1]["clientOperationId"] as? String)
        StubURLProtocol.appendStream(Data("data: [DONE]\n\n".utf8))
    }

    func testOperationCancellationRejectsAReceiptForAnotherScope() async throws {
        let response = #"{"ok":true,"outcome":"cancelled_before_admission","conversationId":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa","clientOperationId":"bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb","taskId":null,"effectStatus":"not_started"}"#
        StubURLProtocol.prime([], paths: [
            "/api/mobile/v1/chat/cancel": [.success(status: 200, body: Data(response.utf8))],
        ])
        do {
            _ = try await makeClient().cancelChatOperation(
                conversationId: "11111111-1111-4111-8111-111111111111",
                clientOperationId: "22222222-2222-4222-8222-222222222222"
            )
            XCTFail("A receipt for another chat operation must never settle this one")
        } catch APIError.invalidResponse {
            // Expected: the identity echo is part of the cancellation receipt.
        }
    }

    @MainActor
    func testUnknownOperationCancellationKeepsTheSameTurnFence() async throws {
        let model = try await notificationModel()
        StubURLProtocol.prime([], paths: [
            "/api/mobile/v1/chat": [.stream(body: Data())],
            "/api/mobile/v1/chat/cancel": [.operationCancellation(status: 503, outcome: "unknown")],
        ])
        model.send("Keep this operation fenced")
        while !StubURLProtocol.urls.contains(where: { $0.path == "/api/mobile/v1/chat" }) { await Task.yield() }
        model.cancelSend()
        while !StubURLProtocol.urls.contains(where: { $0.path == "/api/mobile/v1/chat/cancel" }) { await Task.yield() }
        let deadline = ContinuousClock.now.advanced(by: .seconds(3))
        while model.isCancellingSend, ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(10)) }
        XCTAssertFalse(model.isCancellingSend)
        XCTAssertTrue(model.isSending)
        XCTAssertEqual(model.sendDisplayState?.phase, .stopping,
            "An unconfirmed stop remains visibly pending after the cancellation request itself returns unknown")
        XCTAssertTrue(model.errorMessage?.localizedCaseInsensitiveContains("outcome is unknown") == true)

        model.send("This must not create a second operation")
        XCTAssertEqual(StubURLProtocol.urls.filter { $0.path == "/api/mobile/v1/chat" }.count, 1)
        XCTAssertEqual(StubURLProtocol.urls.filter { $0.path == "/api/mobile/v1/chat/cancel" }.count, 1)
        StubURLProtocol.appendStream(Data("data: [DONE]\n\n".utf8))
    }

    @MainActor
    func testTalkHealthFollowUpSpeaksEachDurableAnswerOnce() async throws {
        var passages: [[String]] = []
        let model = try await notificationModel { message in
            passages.append(SpeakableText.passages(for: message))
        }
        model.speechAlwaysOn = true
        let scope = try XCTUnwrap(model.composerDraftScope)
        let chatPath = "/api/mobile/v1/chat"
        let statusPath = "/api/mobile/v1/chat/status"
        let turns = [
            ("How many steps did I take yesterday, and how was my heart rate?",
             "I don’t have access to yesterday’s step count or heart-rate data. This assistant doesn’t connect directly to Apple Health. If you have a compatible MCP server for these readings, you can add it under Connected tools in web Settings or iPhone More.",
             "33333333-3333-4333-8333-333333333333"),
            ("And today?",
             "I don’t have access to today’s step count or heart-rate data. This assistant doesn’t connect directly to Apple Health. If you have a compatible MCP server for these readings, you can add it under Connected tools in web Settings or iPhone More.",
             "44444444-4444-4444-8444-444444444444"),
        ]
        StubURLProtocol.prime([], paths: [
            chatPath: turns.map { _, _, taskID in
                .taskStream(body: Data("data: [DONE]\n\n".utf8), taskId: taskID)
            },
            statusPath: try turns.map { _, answer, taskID in
                let reply = ChatMessage(id: "final-\(taskID)", role: .assistant,
                    parts: [.init(type: "text", text: answer)], metadata: ["taskId": .string(taskID)])
                let updates = ChatUpdates(taskStatus: "done", messages: [reply], refreshed: [],
                    superseded: nil, nextCursor: nil, hasMore: false, activity: [])
                return .success(status: 200, body: try JSONEncoder().encode(updates))
            },
        ])

        for (index, turn) in turns.enumerated() {
            let (transcript, answer, taskID) = turn
            let snapshot = try XCTUnwrap(model.composerDraftSnapshot(in: scope))
            XCTAssertTrue(model.holdTalkUtterance(transcript, in: scope))
            model.send(transcript, spoken: true,
                composerDraftContext: .init(origin: snapshot, localDraft: snapshot.text))
            XCTAssertTrue(model.talkTurnWasAdmitted(transcript, in: scope))

            let settled = try await waitForReplyPollFixture {
                model.canAdmitOrdinarySend && passages.count >= index + 1
            }
            XCTAssertTrue(settled)
            XCTAssertEqual(model.messages.filter { $0.id == "final-\(taskID)" }.map(\.text), [answer])
            XCTAssertEqual(passages, turns.prefix(index + 1).map { [$0.1] })
        }

        let requests = StubURLProtocol.requests.filter { $0.1.path == chatPath }
        XCTAssertEqual(requests.count, turns.count)
        var operationIDs: Set<String> = []
        for (request, turn) in zip(requests, turns) {
            let payload = try XCTUnwrap(JSONSerialization.jsonObject(with: request.3) as? [String: Any])
            XCTAssertEqual(payload["spoken"] as? Bool, true)
            let messages = try XCTUnwrap(payload["messages"] as? [[String: Any]])
            let parts = try XCTUnwrap(messages.first?["parts"] as? [[String: Any]])
            XCTAssertEqual(parts.first?["text"] as? String, turn.0)
            operationIDs.insert(try XCTUnwrap(payload["clientOperationId"] as? String))
        }
        XCTAssertEqual(operationIDs.count, turns.count)
    }

    @MainActor
    func testAutomaticSpeechWaitsForDurableApprovalClassification() async throws {
        var spoken: [[String]] = []
        let model = try await notificationModel { message in
            spoken.append(SpeakableText.passages(for: message))
        }
        model.speechAlwaysOn = true
        let chatPath = "/api/mobile/v1/chat"
        let statusPath = "/api/mobile/v1/chat/status"
        let delta = try JSONSerialization.data(withJSONObject: [
            "type": "text-delta", "delta": "Transfer code 918273 to Acme now.",
        ])
        let unrelated = ChatMessage(id: "other-approval", role: .assistant,
            parts: [.init(type: "approval", approvalId: "approval-other", status: "pending")],
            metadata: [
                "taskId": .string("22222222-2222-4222-8222-222222222222"),
                "clientOperationId": .string("33333333-3333-4333-8333-333333333333"),
            ])
        let legacy = ChatMessage(id: "legacy-approval", role: .assistant,
            parts: [.init(type: "approval", approvalId: "approval-legacy", status: "pending")])
        let unrelatedUpdates = ChatUpdates(taskStatus: nil, messages: [unrelated, legacy],
            refreshed: [], superseded: nil, nextCursor: "cursor-unrelated", hasMore: false, activity: [])
        StubURLProtocol.prime([], paths: [
            chatPath: [.stream(body: Data("data: \(String(decoding: delta, as: UTF8.self))\n\n".utf8))],
            statusPath: [.success(status: 200, body: try JSONEncoder().encode(unrelatedUpdates))],
            "/api/mobile/v1/overview": [.success(status: 200, body: try overviewBody(pending: []))],
            "/api/mobile/v1/workspace": [.success(status: 401, body: Data())],
        ])
        model.send("Review this transfer")
        let streamAppeared = try await waitForReplyPollFixture(seconds: 10) {
            model.messages.contains(where: { $0.text.contains("918273") })
        }
        try requireReplyPollFixtureStage(streamAppeared, "The staged chat stream did not expose its first delta")
        XCTAssertTrue(spoken.isEmpty, "Streaming text must wait for the durable response's privacy classification")

        let request = try XCTUnwrap(StubURLProtocol.requests.first(where: { $0.1.path == chatPath }))
        let payload = try XCTUnwrap(JSONSerialization.jsonObject(with: request.3) as? [String: Any])
        let operationId = try XCTUnwrap(payload["clientOperationId"] as? String)
        let approvalReply = ChatMessage(id: "durable-approval-reply", role: .assistant,
            parts: [.init(type: "approval", approvalId: "approval-1",
                summary: "Transfer code 918273 to Acme now.", status: "pending")],
            metadata: [
                "taskId": .string("44444444-4444-4444-8444-444444444444"),
                "clientOperationId": .string(operationId),
            ])
        let updates = ChatUpdates(taskStatus: nil, messages: [approvalReply], refreshed: [], superseded: nil,
            nextCursor: "cursor-approval", hasMore: false, activity: [])
        StubURLProtocol.appendOutcome(.held(status: 200, body: try JSONEncoder().encode(updates)), path: statusPath)
        StubURLProtocol.appendStream(Data("data: [DONE]\n\n".utf8), operationId: operationId)
        defer { StubURLProtocol.releaseHeldResponse(path: statusPath) }
        let pollDeadline = ContinuousClock.now.advanced(by: .seconds(3))
        while !StubURLProtocol.isHoldingResponse(path: statusPath), ContinuousClock.now < pollDeadline {
            try await Task.sleep(for: .milliseconds(20))
        }
        XCTAssertTrue(StubURLProtocol.isHoldingResponse(path: statusPath))
        XCTAssertTrue(model.messages.contains(where: { $0.id == unrelated.id }))
        XCTAssertTrue(model.messages.contains(where: { $0.id == legacy.id }))
        XCTAssertTrue(spoken.isEmpty, "Unrelated and unbound approvals must stay silent")
        StubURLProtocol.releaseHeldResponse(path: statusPath)

        let speechDeadline = ContinuousClock.now.advanced(by: .seconds(3))
        while spoken.isEmpty, ContinuousClock.now < speechDeadline {
            try await Task.sleep(for: .milliseconds(20))
        }
        XCTAssertEqual(spoken, [["A decision is waiting for you."]])
        XCTAssertFalse(spoken.flatMap { $0 }.joined().contains("918273"))
    }

    @MainActor
    func testTurningLocationSharingOffDuringCapturePreventsTransmission() async throws {
        let suite = "assistant.location-consent-tests.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        defaults.set(true, forKey: AppModel.shareLocationKey)
        var capture: CheckedContinuation<(location: CLLocation, label: String)?, Never>?
        let model = AppModel(apiClient: makeClient(), defaults: defaults, captureCurrentPlace: {
            await withCheckedContinuation { capture = $0 }
        })
        StubURLProtocol.prime([])
        let sharing = Task { await model.shareLocationIfEnabled(force: true) }
        while capture == nil { await Task.yield() }

        defaults.set(false, forKey: AppModel.shareLocationKey)
        model.locationSharingPreferenceChanged(enabled: false)
        capture?.resume(returning: (
            CLLocation(latitude: 37.7749, longitude: -122.4194),
            "San Francisco"
        ))
        await sharing.value

        XCTAssertTrue(StubURLProtocol.attempts.isEmpty)
    }

    func testOverlappingNotificationTurnCleanupKeepsTheNewerTurnGuarded() {
        var settlements = NotificationTurnSettlements()
        let cancelledTurn = settlements.begin()
        let completedNewerTurn = settlements.begin()
        settlements.finish(cancelledTurn)
        XCTAssertTrue(settlements.isSettling, "An older cancellation cannot release a newer turn's settlement")
        settlements.finish(cancelledTurn)
        XCTAssertTrue(settlements.isSettling, "Repeated older cleanup cannot release another token")
        settlements.finish(completedNewerTurn)
        XCTAssertFalse(settlements.isSettling)
    }

    @MainActor
    func testColdLaunchNotificationWaitsForBootstrapAndOpensItsAuthenticatedConversation() async throws {
        let model = AppModel(apiClient: makeClient())
        model.scenePhaseDidChange(.background)
        StubURLProtocol.prime([])
        await model.openNotificationDestination(try notificationDestination(conversation: notificationSideID, owner: notificationOwner))
        XCTAssertTrue(StubURLProtocol.attempts.isEmpty, "No unverified destination is fetched before owner bootstrap")
        StubURLProtocol.prime([], paths: [
            "/api/mobile/v1/bootstrap": [.delayed(after: 0.04, status: 200, body: try notificationBootstrap())],
            "/api/mobile/v1/chats/\(notificationSideID)": [.success(status: 200, body: try JSONEncoder().encode(notificationConversation(notificationSideID)))],
            "/api/mobile/v1/overview": [.success(status: 401, body: Data())],
        ])
        await model.refreshAll(reportFailure: false)
        XCTAssertEqual(model.conversationId, notificationSideID)
        let paths = StubURLProtocol.urls.map(\.path)
        XCTAssertEqual(paths.count, 3)
        XCTAssertEqual(Set(paths.prefix(2)), ["/api/mobile/v1/bootstrap", "/api/mobile/v1/overview"],
            "Both startup reads leave together; navigation still waits for authenticated bootstrap")
        XCTAssertEqual(paths.last, "/api/mobile/v1/chats/\(notificationSideID)")
    }

    private var pulseNotificationMessageID: String { "00000000-0000-4000-8000-000000000041" }
    private var pulseNotificationSiblingID: String { "00000000-0000-4000-8000-000000000042" }

    private func pulseNotificationChat(includeTarget: Bool) throws -> Data {
        func mailCard(_ id: String, title: String) -> ChatMessage {
            .init(id: id, role: .assistant, parts: [
                .init(type: "data-card", data: .object([
                    "kind": .string("proactive-alert"),
                    "category": .string("email"),
                    "id": .string("mail-action:\(id)"),
                    "title": .string(title),
                ]))
            ])
        }
        let chat = notificationConversation(notificationSideID)
        let target = includeTarget ? [mailCard(pulseNotificationMessageID, title: "Return library books")] : []
        return try JSONEncoder().encode(ConversationView(
            conversation: chat.conversation, agentName: chat.agentName, agentTimezone: chat.agentTimezone,
            messages: target + [mailCard(pulseNotificationSiblingID, title: "Confirm garden club date")],
            models: [], goalTitle: nil, canArchive: true, cursor: nil, asyncTurn: nil,
            notificationMessageOutsideWindow: includeTarget ? true : nil
        ))
    }

    @MainActor
    private func pulseNotificationResponse(
        _ manager: NotificationManager, owner: String
    ) async throws -> AssistantNotificationDestination {
        await manager.handleResponse(actionIdentifier: UNNotificationDefaultActionIdentifier, userInfo: [
            "aps": ["category": "ASSISTANT_UPDATE"],
            "route": "chat",
            "agentId": owner,
            "conversationId": notificationSideID,
            "messageId": pulseNotificationMessageID,
        ])
        return try XCTUnwrap(manager.pendingDestination)
    }

    func testCommitmentNotificationRequiresTheExactSavedDueOccurrence() throws {
        let dueAt = "2026-12-20T19:30:00.000Z"
        var data: [AnyHashable: Any] = [
            "route": "chat", "agentId": notificationOwner, "conversationId": notificationSideID,
            "commitmentMessageId": pulseNotificationMessageID,
            "commitmentId": pulseNotificationSiblingID, "commitmentDueAt": dueAt,
        ]
        let destination = try XCTUnwrap(AssistantNotificationDestination(userInfo: data))
        XCTAssertEqual(destination.messageID, pulseNotificationMessageID)
        XCTAssertEqual(destination.commitmentOccurrence?.cardKey,
                       "commitment-due:\(pulseNotificationSiblingID):\(dueAt)")
        XCTAssertFalse(destination.belongsTo(ownerID: "other-owner"))
        data["commitmentMessageId"] = nil
        XCTAssertNil(AssistantNotificationDestination(userInfo: data))
        data["commitmentId"] = nil
        data["commitmentDueAt"] = nil
        let generic = try XCTUnwrap(AssistantNotificationDestination(userInfo: data))
        XCTAssertEqual(generic.conversationID, notificationSideID)
        XCTAssertNil(generic.messageID)
    }

    @MainActor
    func testMailSnoozeNotificationUsesTheSignedInOwnerClock() async throws {
        let owner = "00000000-0000-4000-8000-000000000040"
        let target = try XCTUnwrap(NotificationManager.responseDestination(
            NotificationManager.snoozeMailAction, category: NotificationManager.mailObligationCategory,
            userInfo: ["route": "chat", "agentId": owner, "conversationId": notificationSideID,
                       "messageId": pulseNotificationMessageID, "mailResolutionVersion": "1"]
        ))
        let zone = "America/Los_Angeles"
        let cases = [(zone, "2026-11-01T08:30:00Z"), (zone, "2026-11-01T09:30:00.000Z"),
                     ("Invalid/Zone", "2026-11-01T09:30:00Z")]
        var messages: [String] = []
        for (ownerZone, wake) in cases {
            let model = AppModel(apiClient: makeClient())
            model.scenePhaseDidChange(.background)
            StubURLProtocol.prime([], paths: [
                "/api/mobile/v1/bootstrap": [.success(status: 200, body: try notificationBootstrap(owner: owner, ownerTimeZone: ownerZone))],
                "/api/mobile/v1/overview": [.success(status: 401, body: Data())],
            ])
            await model.refreshAll(reportFailure: false)
            let receipt = try JSONSerialization.data(withJSONObject: ["status": "snoozed", "version": 2, "snoozedUntil": wake])
            StubURLProtocol.prime([], paths: [
                "/api/mobile/v1/email-obligations": [.success(status: 200, body: receipt)],
                "/api/mobile/v1/chats/\(notificationSideID)": [.success(status: 200, body: try pulseNotificationChat(includeTarget: true))],
            ])
            await model.openNotificationDestination(target)
            XCTAssertEqual(model.mailNotificationReceipt?.title, "Obligation snoozed")
            let message = try XCTUnwrap(model.mailNotificationReceipt?.message)
            if ownerZone == zone {
                let label = try XCTUnwrap(GeneratedCardValue.displayInstant(wake, ownerTimeZoneID: zone))
                XCTAssertEqual(message, "Snoozed until \(label).")
            } else {
                XCTAssertEqual(message, "The wake time is unavailable.")
            }
            messages.append(message)
            XCTAssertEqual(StubURLProtocol.attempts, ["POST", "GET"])
            XCTAssertEqual(model.notificationMessageFocus?.messageID, pulseNotificationMessageID)
        }
        XCTAssertNotEqual(messages[0], messages[1], "Repeated owner-local clocks retain their different offsets")
    }

    @MainActor
    func testCommitmentNotificationReceiptUsesTheSignedInOwnerClock() async throws {
        let model = AppModel(apiClient: makeClient())
        model.scenePhaseDidChange(.background)
        let zone = "America/Los_Angeles"
        StubURLProtocol.prime([], paths: [
            "/api/mobile/v1/bootstrap": [.success(status: 200, body: try notificationBootstrap(ownerTimeZone: zone))],
            "/api/mobile/v1/overview": [.success(status: 401, body: Data())],
        ])
        await model.refreshAll(reportFailure: false)
        let cases: [(String, CommitmentReminderDecision.Action)] = [
            ("2026-11-01T08:30:00Z", .snooze), ("2026-11-01T09:30:00.000Z", .snooze),
            ("2026-11-26T07:45:00Z", .resolve),
        ]
        var messages: [String] = []
        for (instant, action) in cases {
            let target = try XCTUnwrap(NotificationManager.responseDestination(
                action == .snooze ? NotificationManager.snoozeCommitmentAction : NotificationManager.resolveCommitmentAction,
                category: NotificationManager.snoozableCommitmentCategory,
                userInfo: ["route": "chat", "agentId": notificationOwner, "conversationId": notificationSideID,
                           "commitmentMessageId": pulseNotificationMessageID, "commitmentId": pulseNotificationSiblingID,
                           "commitmentDueAt": "2026-12-20T19:30:00.000Z", "commitmentExpectedUpdatedAt": "2026-10-01T00:00:00.000Z",
                           action.operationKey: UUID().uuidString]
            ))
            let decision = try XCTUnwrap(target.commitmentDecision)
            var receipt = decision.fields
            receipt["status"] = action == .snooze ? "snoozed" : "resolved"
            receipt[action == .snooze ? "snoozedUntil" : "resolvedAt"] = instant
            StubURLProtocol.prime([.success(status: 200, body: try JSONEncoder().encode(receipt))])
            await model.openNotificationDestination(target)
            let feedback = try XCTUnwrap(model.commitmentNotificationFeedback)
            let label = try XCTUnwrap(GeneratedCardValue.displayInstant(instant, ownerTimeZoneID: zone))
            XCTAssertTrue(feedback.contains(label), feedback)
            messages.append(feedback)
            XCTAssertEqual(StubURLProtocol.attempts, ["GET"], "Replayed receipts must remain read-only")
        }
        XCTAssertNotEqual(messages[0], messages[1], "Repeated owner-local clocks retain their different offsets")
    }

    func testPulseReviewAndDefaultTapUseTheSameExactReadOnlyTarget() throws {
        var payload: [AnyHashable: Any] = [
            "route": "chat", "agentId": notificationOwner, "conversationId": notificationSideID,
            "messageId": pulseNotificationMessageID, "messageKind": "pulse-review",
        ]
        let open = try XCTUnwrap(NotificationManager.responseDestination(
            UNNotificationDefaultActionIdentifier,
            category: NotificationManager.pulseReviewCategory, userInfo: payload
        ))
        let review = NotificationManager.responseDestination(
            NotificationManager.reviewPulseAction,
            category: NotificationManager.pulseReviewCategory, userInfo: payload
        )
        XCTAssertEqual(review, open)
        XCTAssertEqual(open.messageID, pulseNotificationMessageID)
        XCTAssertTrue(open.belongsTo(ownerID: notificationOwner))
        XCTAssertFalse(open.belongsTo(ownerID: UUID().uuidString))
        XCTAssertNil(open.commitmentDecision)
        XCTAssertNil(open.mailResolutionVersion)
        XCTAssertNil(open.shipmentChoice)
        XCTAssertNil(NotificationManager.responseDestination(
            NotificationManager.reviewPulseAction,
            category: NotificationManager.updateCategory, userInfo: payload
        ))
        XCTAssertNil(NotificationManager.responseDestination(
            UNNotificationDismissActionIdentifier,
            category: NotificationManager.pulseReviewCategory, userInfo: payload
        ))
        payload["messageId"] = nil
        XCTAssertNil(NotificationManager.responseDestination(
            NotificationManager.reviewPulseAction,
            category: NotificationManager.pulseReviewCategory, userInfo: payload
        ))
    }

    func testInvoiceNotificationRequiresAnExactPulseCategoryAndTypedSnooze() throws {
        let owner = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
        let cardID = "bill-due:" + String(repeating: "a", count: 64)
        let operation = UUID()
        var payload: [AnyHashable: Any] = [
            "route": "chat", "agentId": owner, "conversationId": notificationSideID,
            "messageId": pulseNotificationMessageID, "messageKind": "pulse-review",
            "invoiceSnoozeCardId": cardID, "invoiceSnoozeOperationId": operation.uuidString,
        ]
        let category = NotificationManager.invoiceSnoozeCategory
        let open = try XCTUnwrap(NotificationManager.responseDestination(
            UNNotificationDefaultActionIdentifier, category: category, userInfo: payload
        ))
        XCTAssertEqual(open.messageID, pulseNotificationMessageID)
        XCTAssertEqual(open.invoiceCardID, cardID)
        XCTAssertNil(open.invoiceSnoozeChoice)
        XCTAssertEqual(open, NotificationManager.responseDestination(
            NotificationManager.reviewPulseAction, category: category, userInfo: payload
        ))
        let selected = try XCTUnwrap(NotificationManager.responseDestination(
            NotificationManager.snoozeInvoiceAction, category: category, userInfo: payload
        ))
        XCTAssertEqual(selected.invoiceSnoozeChoice?.operationID, operation)
        XCTAssertEqual(selected.invoiceSnoozeChoice?.cardID, cardID)
        XCTAssertTrue(selected.belongsTo(ownerID: owner))
        XCTAssertFalse(selected.belongsTo(ownerID: UUID().uuidString.lowercased()))
        XCTAssertNil(NotificationManager.responseDestination(
            NotificationManager.snoozeInvoiceAction, category: NotificationManager.pulseReviewCategory, userInfo: payload
        ))
        XCTAssertNil(NotificationManager.responseDestination(
            NotificationManager.shipmentDoneAction, category: category, userInfo: payload
        ))
        payload["shipmentMessageId"] = pulseNotificationSiblingID
        XCTAssertNil(NotificationManager.responseDestination(
            NotificationManager.snoozeInvoiceAction, category: category, userInfo: payload
        ))
        payload["shipmentMessageId"] = nil
        payload["invoiceSnoozeCardId"] = "../wrong-card"
        XCTAssertNil(NotificationManager.responseDestination(
            NotificationManager.snoozeInvoiceAction, category: category, userInfo: payload
        ))
    }

    @MainActor
    func testInvoiceNotificationRecoversLostWriteAndNeverAdoptsALaterReceipt() async throws {
        let owner = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
        let cardID = "bill-due:" + String(repeating: "a", count: 64)
        let operation = UUID()
        var payload: [AnyHashable: Any] = [
            "route": "chat", "agentId": owner, "conversationId": notificationSideID,
            "messageId": pulseNotificationMessageID, "messageKind": "pulse-review",
            "invoiceSnoozeCardId": cardID, "invoiceSnoozeOperationId": operation.uuidString,
        ]
        let center = UNUserNotificationCenter.current()
        let previousDelegate = center.delegate
        let manager = NotificationManager(center: center)
        defer { center.delegate = previousDelegate }
        let category = NotificationManager.invoiceSnoozeCategory
        let action = NotificationManager.snoozeInvoiceAction
        await manager.handleResponse(actionIdentifier: action, userInfo: payload, category: category)
        let selection = try XCTUnwrap(manager.pendingDestination)
        let model = AppModel(apiClient: makeClient())
        model.scenePhaseDidChange(.background)
        StubURLProtocol.prime([], paths: [
            "/api/mobile/v1/bootstrap": [.success(status: 200, body: try notificationBootstrap(owner: owner))],
            "/api/mobile/v1/overview": [.success(status: 401, body: Data())],
        ])
        await model.refreshAll(reportFailure: false)

        func receipt(_ status: String, version: Int, operationID: UUID? = nil) throws -> StubURLProtocol.Outcome {
            .success(status: 200, body: try JSONSerialization.data(withJSONObject: [
                "status": status, "version": version, "operationId": operationID?.uuidString as Any? ?? NSNull(),
                "snoozedUntil": status == "snoozed" ? "2030-01-01T12:00:00.000Z" as Any : NSNull(),
                "canSnooze": status == "active",
            ]))
        }
        let saved = try receipt("snoozed", version: 1, operationID: operation)
        StubURLProtocol.prime([try receipt("active", version: 0), .failure(URLError(.networkConnectionLost)), saved])
        await model.openNotificationDestination(selection)
        XCTAssertEqual(StubURLProtocol.attempts, ["GET", "POST", "GET"])
        XCTAssertEqual(model.notificationDeliveryFeedback, "Invoice snoozed for 1 day.")
        let scope = [
            URLQueryItem(name: "conversationId", value: notificationSideID),
            URLQueryItem(name: "messageId", value: pulseNotificationMessageID),
            URLQueryItem(name: "cardId", value: cardID),
        ]
        for url in StubURLProtocol.urls {
            XCTAssertEqual(url.path, "/api/mobile/v1/chat/delivery-notice")
            XCTAssertEqual(URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems, scope)
        }
        let posted = try XCTUnwrap(StubURLProtocol.bodies.dropFirst().first)
        let decision = try XCTUnwrap(JSONSerialization.jsonObject(with: posted) as? [String: Any])
        XCTAssertEqual(decision["decision"] as? String, "snooze")
        XCTAssertEqual(decision["expectedVersion"] as? Int, 0)
        XCTAssertEqual(decision["operationId"] as? String, operation.uuidString)

        StubURLProtocol.prime([saved])
        await model.openNotificationDestination(selection)
        XCTAssertEqual(StubURLProtocol.attempts, ["GET"])
        StubURLProtocol.prime([try receipt("active", version: 1, operationID: UUID())])
        await model.openNotificationDestination(selection)
        XCTAssertEqual(StubURLProtocol.attempts, ["GET"])
        XCTAssertEqual(model.notificationDeliveryFeedback, "This invoice notice has changed. Open the saved card to see its state.")

        StubURLProtocol.prime([.success(status: 404, body: Data())])
        await model.openNotificationDestination(selection)
        XCTAssertEqual(StubURLProtocol.attempts, ["GET"])
        XCTAssertEqual(model.notificationDeliveryFeedback, "This invoice notice is no longer available.")

        payload["agentId"] = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
        let foreign = try XCTUnwrap(NotificationManager.responseDestination(action, category: category, userInfo: payload))
        StubURLProtocol.prime([])
        await model.openNotificationDestination(foreign)
        XCTAssertTrue(StubURLProtocol.attempts.isEmpty)
    }

    func testShipmentDefaultResponseSharesTheSavedTargetAndLeavesGenericOpenAlone() throws {
        let messageID = "briefing:\(pulseNotificationMessageID)"
        let cardID = "delivery-today:gmail:fictional"
        let operation = UUID()
        var payload: [AnyHashable: Any] = [
            "route": "chat", "agentId": notificationOwner, "conversationId": notificationSideID,
            "shipmentMessageId": messageID, "shipmentCardId": cardID,
            "snoozeOperationId": operation.uuidString,
        ]
        let open = try XCTUnwrap(NotificationManager.responseDestination(
            UNNotificationDefaultActionIdentifier,
            category: NotificationManager.shipmentCategory, userInfo: payload
        ))
        XCTAssertEqual(open.messageID, messageID)
        XCTAssertEqual(open.shipmentCardID, cardID)
        XCTAssertNil(open.shipmentChoice)

        let snooze = try XCTUnwrap(NotificationManager.responseDestination(
            NotificationManager.shipmentSnoozeAction,
            category: NotificationManager.shipmentCategory, userInfo: payload
        ))
        XCTAssertEqual(snooze.shipmentChoice?.target.messageID, messageID)
        XCTAssertEqual(snooze.shipmentChoice?.target.cardID, cardID)
        XCTAssertEqual(snooze.shipmentChoice?.operationID, operation)
        XCTAssertNil(snooze.messageID)

        let generic = try XCTUnwrap(NotificationManager.responseDestination(
            UNNotificationDefaultActionIdentifier,
            category: NotificationManager.updateCategory, userInfo: payload
        ))
        XCTAssertEqual(generic.conversationID, notificationSideID)
        XCTAssertNil(generic.messageID)
        XCTAssertNil(generic.shipmentCardID)

        payload["shipmentCardId"] = "../other-card"
        XCTAssertNil(NotificationManager.responseDestination(
            UNNotificationDefaultActionIdentifier,
            category: NotificationManager.shipmentCategory, userInfo: payload
        ))
    }

    @MainActor
    func testPulseMailNotificationOpensExactSavedCardAfterBootstrapAndOnRepeat() async throws {
        let center = UNUserNotificationCenter.current()
        let previousDelegate = center.delegate
        let manager = NotificationManager(center: center)
        defer { center.delegate = previousDelegate }
        let model = AppModel(apiClient: makeClient())
        model.scenePhaseDidChange(.background)

        StubURLProtocol.prime([])
        let first = try await pulseNotificationResponse(manager, owner: notificationOwner)
        await model.openNotificationDestination(first)
        manager.consumePendingDestination(first)
        XCTAssertTrue(StubURLProtocol.attempts.isEmpty)
        XCTAssertNil(model.notificationMessageFocus)

        let chatPath = "/api/mobile/v1/chats/\(notificationSideID)"
        let savedChat = try pulseNotificationChat(includeTarget: true)
        StubURLProtocol.prime([], paths: [
            "/api/mobile/v1/bootstrap": [.success(status: 200, body: try notificationBootstrap())],
            "/api/mobile/v1/overview": [.success(status: 401, body: Data())],
            chatPath: [.success(status: 200, body: savedChat)],
        ])
        await model.refreshAll(reportFailure: false)
        XCTAssertEqual(model.conversationId, notificationSideID)
        XCTAssertEqual(model.notificationMessageFocus?.messageID, pulseNotificationMessageID)
        XCTAssertEqual(model.notificationMessageOutsideWindowID, pulseNotificationMessageID)
        let firstFocus = model.notificationMessageFocus
        XCTAssertEqual(StubURLProtocol.urls.last?.query, "messageId=\(pulseNotificationMessageID)")
        XCTAssertTrue(StubURLProtocol.requestTimeline.allSatisfy { $0.method == "GET" })
        model.present(.settings)

        StubURLProtocol.prime([.success(status: 200, body: savedChat)])
        let replay = try await pulseNotificationResponse(manager, owner: notificationOwner)
        await model.openNotificationDestination(replay)
        manager.consumePendingDestination(replay)
        XCTAssertEqual(model.notificationMessageFocus?.messageID, pulseNotificationMessageID)
        XCTAssertNotEqual(model.notificationMessageFocus, firstFocus)
        XCTAssertEqual(StubURLProtocol.urls.map(\.path), [chatPath])
    }

    @MainActor
    func testPulseMailNotificationRejectsStaleCardAndForeignOwner() async throws {
        let center = UNUserNotificationCenter.current()
        let previousDelegate = center.delegate
        let manager = NotificationManager(center: center)
        defer { center.delegate = previousDelegate }
        let model = try await notificationModel()
        model.present(.settings)
        StubURLProtocol.prime([])
        let foreign = try await pulseNotificationResponse(manager, owner: "foreign-owner")
        await model.openNotificationDestination(foreign)
        manager.consumePendingDestination(foreign)
        XCTAssertTrue(StubURLProtocol.attempts.isEmpty)
        XCTAssertEqual(model.presentedRoute, .settings)
        XCTAssertNil(model.notificationMessageFocus)

        let coldModel = AppModel(apiClient: makeClient())
        coldModel.scenePhaseDidChange(.background)
        coldModel.present(.settings)
        let stale = try await pulseNotificationResponse(manager, owner: notificationOwner)
        await coldModel.openNotificationDestination(stale)
        manager.consumePendingDestination(stale)
        StubURLProtocol.prime([], paths: [
            "/api/mobile/v1/bootstrap": [.success(status: 200, body: try notificationBootstrap())],
            "/api/mobile/v1/overview": [.success(status: 401, body: Data())],
            "/api/mobile/v1/chats/\(notificationSideID)": [
                .success(status: 200, body: try pulseNotificationChat(includeTarget: false)),
            ],
        ])
        await coldModel.refreshAll()
        XCTAssertNil(coldModel.notificationMessageFocus)
        XCTAssertEqual(coldModel.presentedRoute, .settings)
        XCTAssertEqual(coldModel.conversationId, notificationPrimaryID)
        XCTAssertEqual(coldModel.errorMessage, "This notification’s card is no longer available.")
    }

    @MainActor
    func testForwardedMailAndCuriosityOpenOnlyTheirExactSavedMessage() async throws {
        let cases: [(kind: String, role: ChatRole, text: String)] = [
            ("forwarded-mail", .user, "A forwarded library notice"),
            ("graph-curiosity", .assistant, "Would you like to remember the library hours?"),
        ]
        let path = "/api/mobile/v1/chats/\(notificationSideID)"
        let sibling = ChatMessage(id: notificationOtherID, role: .assistant, parts: [
            .init(type: "text", text: "A newer unrelated message"),
        ])
        for item in cases {
            let model = try await notificationModel()
            model.present(.settings)
            var parts: [MessagePart] = [.init(type: "text", text: item.text)]
            if item.kind == "graph-curiosity" {
                parts.append(.init(type: "data-curiosity-notice", data: .object([
                    "id": .string(pulseNotificationMessageID),
                ])))
            }
            let exact = ChatMessage(id: pulseNotificationMessageID, role: item.role, parts: parts)
            func payload(owner: String) -> [AnyHashable: Any] {
                [
                    "route": "chat", "agentId": owner, "conversationId": notificationSideID,
                    "messageId": exact.id, "messageKind": item.kind,
                ]
            }
            func destination(owner: String) throws -> AssistantNotificationDestination {
                try XCTUnwrap(NotificationManager.responseDestination(
                    UNNotificationDefaultActionIdentifier,
                    category: NotificationManager.updateCategory,
                    userInfo: payload(owner: owner)
                ))
            }

            StubURLProtocol.prime([])
            await model.openNotificationDestination(try destination(owner: "foreign-owner"))
            XCTAssertTrue(StubURLProtocol.attempts.isEmpty, item.kind)
            XCTAssertEqual(model.presentedRoute, .settings)
            XCTAssertEqual(model.conversationId, notificationPrimaryID)
            XCTAssertNil(model.notificationMessageFocus)

            var view = notificationConversation(notificationSideID, messages: [exact, sibling])
            view.notificationMessageId = exact.id
            view.notificationMessageOutsideWindow = true
            let valid = try JSONEncoder().encode(view)
            let current = try destination(owner: notificationOwner)
            for _ in 0..<2 {
                StubURLProtocol.prime([.success(status: 200, body: valid)])
                await model.openNotificationDestination(current)
                XCTAssertEqual(model.conversationId, notificationSideID)
                XCTAssertEqual(model.messages.first?.id, exact.id)
                XCTAssertEqual(model.messages.first?.text, item.text)
                XCTAssertEqual(model.notificationMessageOutsideWindowID, exact.id)
                XCTAssertEqual(model.notificationMessageFocus?.messageID, exact.id)
                XCTAssertEqual(StubURLProtocol.attempts, ["GET"])
                let url = try XCTUnwrap(StubURLProtocol.urls.first)
                XCTAssertEqual(url.path, path)
                let query = try XCTUnwrap(URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems)
                XCTAssertEqual(query, [
                    .init(name: "messageId", value: exact.id),
                    .init(name: "messageKind", value: item.kind),
                    .init(name: "agentId", value: notificationOwner),
                ])
                model.present(.settings)
            }

            var missing = notificationConversation(notificationSideID, messages: [sibling])
            missing.notificationMessageId = sibling.id
            let unavailable = [
                (200, try JSONEncoder().encode(missing)),
                (404, Data(#"{"error":"not_found"}"#.utf8)),
            ]
            for (status, body) in unavailable {
                StubURLProtocol.prime([.success(status: status, body: body)])
                await model.openNotificationDestination(current)
                XCTAssertEqual(StubURLProtocol.attempts, ["GET"])
                XCTAssertEqual(model.presentedRoute, .settings)
                XCTAssertNil(model.notificationMessageFocus, item.kind)
                XCTAssertFalse(model.errorMessage?.isEmpty ?? true)
            }
        }
    }

    @MainActor
    func testExactNotificationDetailsSurviveRoutingAndClearOnManualNavigation() async throws {
        let model = try await notificationModel()
        model.present(.settings)
        let call = try XCTUnwrap(AssistantNotificationDestination(userInfo: [
            "route": "activity", "agentId": notificationOwner, "callId": notificationPrimaryID,
            "checkinId": "synthetic-checkin", "checkinRevision": "3",
        ]))
        let task = try XCTUnwrap(AssistantNotificationDestination(userInfo: [
            "route": "activity", "agentId": notificationOwner, "activityTaskId": notificationSideID,
        ]))
        let card = try XCTUnwrap(AssistantNotificationDestination(userInfo: [
            "route": "cards", "agentId": notificationOwner, "savedCardId": notificationOtherID,
        ]))
        let activity = ActivityStatusResponse(
            id: notificationSideID, status: "needs_attention", progress: "Review the saved task",
            spentUsd: "0", budgetUsdLimit: "1", updatedAt: "2026-10-03T00:00:00Z", archivedAt: nil,
            hasPendingApproval: false, hasActiveAutonomy: false, stuckWaiting: false
        )
        let savedCard = SavedCardRecord(
            id: notificationOtherID, revisionId: "saved-revision", status: "active",
            spec: .object([:]), conversationId: nil, updatedAt: "2026-10-03T00:00:00Z"
        )
        StubURLProtocol.prime([
            .success(status: 200, body: try JSONEncoder().encode(activity)),
            .success(status: 200, body: try JSONEncoder().encode(SavedCardsResponse(cards: [savedCard]))),
        ])

        await model.openNotificationDestination(call)
        XCTAssertEqual(model.presentedRoute, .activity)
        XCTAssertEqual(model.notificationCall, CallCheckinNotificationTarget(
            callID: notificationPrimaryID, checkinID: "synthetic-checkin", revision: 3
        ))
        XCTAssertTrue(StubURLProtocol.attempts.isEmpty)
        // NavigationStack echoes its unchanged path back through the binding as it settles.
        model.syncNavigationPath(model.navigationPath)
        XCTAssertEqual(model.notificationCall?.callID, notificationPrimaryID)

        await model.openNotificationDestination(task)
        XCTAssertEqual(model.presentedRoute, .activity)
        XCTAssertEqual(model.notificationActivity?.id, notificationSideID)
        XCTAssertNil(model.notificationCall)
        model.syncNavigationPath(model.navigationPath)
        XCTAssertEqual(model.notificationActivity?.id, notificationSideID)

        await model.openNotificationDestination(card)
        XCTAssertEqual(model.presentedRoute, .cards)
        XCTAssertEqual(model.notificationSavedCard?.id, notificationOtherID)
        XCTAssertEqual(model.notificationSavedCard?.revisionId, savedCard.revisionId)
        XCTAssertNil(model.notificationActivity)
        model.syncNavigationPath(model.navigationPath)
        XCTAssertEqual(model.notificationSavedCard?.id, notificationOtherID)
        XCTAssertEqual(StubURLProtocol.urls.map(\.path), [
            "/api/mobile/v1/activity/\(notificationSideID)", "/api/mobile/v1/cards",
        ])
        XCTAssertEqual(StubURLProtocol.urls.last?.query, "cardId=\(notificationOtherID)")

        model.present(.cards)
        XCTAssertEqual(model.presentedRoute, .cards)
        XCTAssertNil(model.notificationSavedCard)
        await model.openNotificationDestination(call)
        model.navigationPath.removeLast()
        XCTAssertNil(model.presentedRoute)
        XCTAssertNil(model.notificationCall)
    }

    @MainActor
    func testSingleApprovalNotificationOpensOnlyItsCurrentSignedInReview() async throws {
        let model = try await notificationModel()
        let targetID = notificationSideID
        let pending = pendingApproval(id: targetID, summary: "Review the fictional RSVP")
        let neighbor = pendingApproval(id: notificationOtherID, summary: "Review a different draft")
        let category = NotificationManager.approvalReviewCategory
        let payload: [AnyHashable: Any] = [
            "route": "approvals", "agentId": notificationOwner, "reviewApprovalId": targetID,
        ]
        XCTAssertNil(NotificationManager.responseDestination(
            UNNotificationDefaultActionIdentifier, category: "ASSISTANT_UPDATE", userInfo: payload
        ))
        XCTAssertNil(NotificationManager.responseDestination(
            NotificationManager.approveAction, category: category, userInfo: payload
        ))

        for action in [UNNotificationDefaultActionIdentifier, NotificationManager.reviewApprovalsAction] {
            StubURLProtocol.prime([.success(status: 200, body: try overviewBody(pending: [neighbor, pending]))])
            let destination = try XCTUnwrap(NotificationManager.responseDestination(
                action, category: category, userInfo: payload
            ))
            await model.openNotificationDestination(destination)
            XCTAssertEqual(model.navigationPath, [.route(.approvals), .approvalReview(id: targetID)])
            XCTAssertEqual(StubURLProtocol.attempts, ["GET"])
            XCTAssertEqual(StubURLProtocol.urls.first?.path, "/api/mobile/v1/overview")
            model.syncNavigationPath([.route(.approvals)])
        }

        // A missing exact request opens its existing unavailable state, even when another approval is pending.
        StubURLProtocol.prime([.success(status: 200, body: try overviewBody(pending: [neighbor]))])
        let stale = try XCTUnwrap(NotificationManager.responseDestination(
            UNNotificationDefaultActionIdentifier, category: category, userInfo: payload
        ))
        await model.openNotificationDestination(stale)
        XCTAssertEqual(model.navigationPath, [.route(.approvals), .approvalReview(id: targetID)])
        XCTAssertEqual(model.overview?.approvals.pending.map(\.id), [neighbor.id])
        XCTAssertEqual(StubURLProtocol.attempts, ["GET"])

        model.present(.today)
        StubURLProtocol.prime([])
        let foreign = try XCTUnwrap(NotificationManager.responseDestination(
            UNNotificationDefaultActionIdentifier, category: category,
            userInfo: ["route": "approvals", "agentId": "another-owner", "reviewApprovalId": targetID]
        ))
        await model.openNotificationDestination(foreign)
        XCTAssertEqual(model.navigationPath, [.route(.today)])
        XCTAssertTrue(StubURLProtocol.attempts.isEmpty)
    }

    @MainActor
    func testSavedReminderChatRecoversTheExactDecisionWithoutReposting() async throws {
        let model = try await notificationModel()
        let messageId = notificationOtherID
        let cardId = "reminder-fired:00000000-0000-4000-8000-000000000004"
        let message = ChatMessage(id: messageId, role: .assistant, parts: [
            .init(type: "data-card", data: .object([
                "kind": .string("proactive-alert"), "category": .string("commitment"),
                "id": .string(cardId), "title": .string("Pick up the package"),
            ])),
        ])
        let conversation = notificationConversation(notificationSideID, messages: [message])
        StubURLProtocol.prime([.success(status: 200, body: try JSONEncoder().encode(conversation))])
        let opened = await model.openConversation(id: notificationSideID)
        XCTAssertTrue(opened)
        XCTAssertEqual(model.messages.first?.id, messageId)

        let wakeAt = "2026-11-01T09:15:00.000Z"
        let open = Data(#"{"state":{"status":"open"},"writesPaused":false,"confirmed":false}"#.utf8)
        let snoozed = Data("""
            {"state":{"status":"snoozed","wakeAt":"\(wakeAt)"},"writesPaused":false,"confirmed":false}
            """.utf8)
        let done = Data(#"{"state":{"status":"done"},"writesPaused":false,"confirmed":true}"#.utf8)
        StubURLProtocol.prime([
            .success(status: 200, body: open), .failure(URLError(.networkConnectionLost)),
            .success(status: 200, body: snoozed), .success(status: 200, body: done),
        ])

        let before = try await model.savedReminderOccurrence(messageId: messageId, cardId: cardId, decision: nil)
        XCTAssertEqual(before?.state.status, .open)
        let after = try await model.savedReminderOccurrence(messageId: messageId, cardId: cardId, decision: .snooze)
        XCTAssertEqual(after?.confirmed, true)
        XCTAssertEqual(after?.state.wakeAt, wakeAt)
        let completed = try await model.savedReminderOccurrence(messageId: messageId, cardId: cardId, decision: .done)
        XCTAssertEqual(completed?.state.status, .done)
        XCTAssertEqual(StubURLProtocol.attempts, ["GET", "POST", "GET", "POST"])

        for (_, url, headers, _) in StubURLProtocol.requests {
            XCTAssertEqual(url.path, "/api/mobile/v1/chat/reminder-occurrence")
            let params = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems
            XCTAssertEqual(params, [
                URLQueryItem(name: "conversationId", value: notificationSideID),
                URLQueryItem(name: "messageId", value: messageId),
                URLQueryItem(name: "cardId", value: cardId),
            ])
            XCTAssertEqual(headers.first { $0.key.caseInsensitiveCompare("Authorization") == .orderedSame }?.value,
                           "Bearer t")
        }
        let mutations = try StubURLProtocol.requests.filter { $0.0 == "POST" }.map {
            try JSONDecoder().decode([String: String].self, from: $0.3)
        }
        XCTAssertEqual(mutations, [["decision": "snooze"], ["decision": "done"]])

        StubURLProtocol.prime([])
        do {
            _ = try await model.savedReminderOccurrence(
                messageId: messageId, cardId: "reminder-fired:decoy", decision: .done
            )
            XCTFail("A card outside the saved row must not be mutable")
        } catch is CancellationError {
            XCTAssertTrue(StubURLProtocol.attempts.isEmpty)
        }
    }

    @MainActor
    func testFiredReminderFollowUpChatReadsDoneOnlyAndReopensCompletion() async throws {
        let model = try await notificationModel()
        let messageId = notificationOtherID
        let cardId = "reminder-fired:00000000-0000-4000-8000-000000000004"
        let message = ChatMessage(id: messageId, role: .assistant, parts: [
            .init(type: "data-card", data: .object([
                "kind": .string("proactive-alert"), "category": .string("commitment"),
                "id": .string(cardId), "title": .string("Check the studio booking"),
            ])),
        ])
        let conversation = notificationConversation(notificationSideID, messages: [message])
        StubURLProtocol.prime([.success(status: 200, body: try JSONEncoder().encode(conversation))])
        let opened = await model.openConversation(id: notificationSideID)
        XCTAssertTrue(opened)

        let actionable = Data(#"{"state":{"status":"done-only"},"writesPaused":false,"confirmed":false}"#.utf8)
        let applied = Data(#"{"state":{"status":"done"},"writesPaused":false,"confirmed":true}"#.utf8)
        let reopened = Data(#"{"state":{"status":"done"},"writesPaused":false,"confirmed":false}"#.utf8)
        StubURLProtocol.prime([
            .success(status: 200, body: actionable), .success(status: 200, body: applied),
            .success(status: 200, body: reopened),
        ])
        let before = try await model.savedReminderOccurrence(messageId: messageId, cardId: cardId, decision: nil)
        XCTAssertEqual(before?.state.status, .doneOnly)
        let completed = try await model.savedReminderOccurrence(messageId: messageId, cardId: cardId, decision: .done)
        XCTAssertEqual(completed?.confirmed, true)
        XCTAssertEqual(completed?.state.status, .done)
        let after = try await model.savedReminderOccurrence(messageId: messageId, cardId: cardId, decision: nil)
        XCTAssertEqual(after?.state.status, .done)
        XCTAssertEqual(StubURLProtocol.attempts, ["GET", "POST", "GET"])
        for (method, url, headers, body) in StubURLProtocol.requests {
            XCTAssertEqual(url.path, "/api/mobile/v1/chat/reminder-occurrence")
            XCTAssertEqual(URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems, [
                .init(name: "conversationId", value: notificationSideID),
                .init(name: "messageId", value: messageId), .init(name: "cardId", value: cardId),
            ])
            XCTAssertEqual(headers.first { $0.key.caseInsensitiveCompare("Authorization") == .orderedSame }?.value,
                           "Bearer t")
            if method == "POST" {
                XCTAssertEqual(try JSONDecoder().decode([String: String].self, from: body), ["decision": "done"])
            }
        }
    }

    @MainActor
    func testSavedMorningCommitmentUsesItsExactCardAndReopensTheSnoozeReceipt() async throws {
        let model = try await notificationModel()
        let messageId = notificationOtherID
        let commitmentId = notificationPrimaryID
        let dueAt = "2037-05-03T19:00:00.000Z"
        let expectedUpdatedAt = "2037-05-02T19:00:00.000Z"
        let cardId = "morning-commitment:\(commitmentId):2124990000000"
        let oldCardId = "morning-commitment:\(notificationSideID):2124990000000"
        let ordinaryCardId = "morning-commitment:\(notificationOtherID):2124990000000"
        let message = ChatMessage(id: messageId, role: .assistant, parts: [
            .init(type: "data-card", data: .object([
                "kind": .string("proactive-alert"), "category": .string("commitment"),
                "id": .string(cardId), "title": .string("Return the fictional toolkit"),
                "dueAt": .string(dueAt), "commitmentAction": .object([
                    "id": .string(commitmentId), "dueAt": .string(dueAt),
                    "expectedUpdatedAt": .string(expectedUpdatedAt),
                ]),
            ])),
            .init(type: "data-card", data: .object([
                "kind": .string("proactive-alert"), "category": .string("commitment"),
                "id": .string(oldCardId), "title": .string("An older saved card without a binding"),
            ])),
            .init(type: "data-card", data: .object([
                "kind": .string("briefing"), "id": .string("fixture-briefing"),
                "sections": .array([.object([
                    "type": .string("attention"), "title": .string("Commitments to follow through"),
                    "items": .array([.object([
                        "title": .string("Return the studio pass"),
                        "commitmentAction": .object([
                            "cardId": .string(ordinaryCardId), "id": .string(notificationOtherID),
                            "dueAt": .string(dueAt), "expectedUpdatedAt": .string(expectedUpdatedAt),
                        ]),
                    ])]),
                ])]),
            ])),
        ])
        XCTAssertEqual(message.savedCommitmentActionCardIDs, [cardId, ordinaryCardId])
        let conversation = notificationConversation(notificationSideID, messages: [message])
        StubURLProtocol.prime([.success(status: 200, body: try JSONEncoder().encode(conversation))])
        let opened = await model.openConversation(id: notificationSideID)
        XCTAssertTrue(opened)

        let wakeAt = "2037-05-03T13:00:00.000Z"
        let active = Data(#"{"status":"active","canSnooze":true}"#.utf8)
        let snoozed = Data("""
            {"status":"snoozed","receipt":{"id":"\(commitmentId)","dueAt":"\(dueAt)",
            "expectedUpdatedAt":"\(expectedUpdatedAt)","operationId":"\(notificationSideID)",
            "status":"snoozed","snoozedUntil":"\(wakeAt)"}}
            """.utf8)
        StubURLProtocol.prime([
            .success(status: 200, body: active),
            .success(status: 200, body: snoozed),
            .success(status: 200, body: snoozed),
        ])
        let before = try await model.savedCommitmentCard(messageId: messageId, cardId: cardId, action: nil)
        XCTAssertEqual(before?.canSnooze, true)
        let changed = try await model.savedCommitmentCard(messageId: messageId, cardId: cardId, action: .snooze)
        XCTAssertEqual(changed?.receipt?.snoozedUntil, wakeAt)
        let reopened = try await model.savedCommitmentCard(messageId: messageId, cardId: cardId, action: nil)
        XCTAssertEqual(reopened?.receipt?.operationId, changed?.receipt?.operationId)
        XCTAssertEqual(reopened?.receipt?.snoozedUntil, wakeAt)
        XCTAssertEqual(StubURLProtocol.attempts, ["GET", "POST", "GET"])
        for (method, url, _, body) in StubURLProtocol.requests {
            XCTAssertEqual(url.path, "/api/mobile/v1/chat/commitment-card")
            XCTAssertEqual(URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems, [
                URLQueryItem(name: "conversationId", value: notificationSideID),
                URLQueryItem(name: "messageId", value: messageId),
                URLQueryItem(name: "cardId", value: cardId),
            ])
            if method == "POST" {
                XCTAssertEqual(try JSONDecoder().decode([String: String].self, from: body), ["action": "snooze"])
            }
        }

        let inSnooze = Data("""
            {"status":"snoozed","canDone":true,"receipt":{"id":"\(notificationOtherID)","dueAt":"\(dueAt)",
            "expectedUpdatedAt":"\(expectedUpdatedAt)","operationId":"\(notificationSideID)",
            "status":"snoozed","snoozedUntil":"\(wakeAt)"}}
            """.utf8)
        let closed = Data(#"{"status":"done"}"#.utf8)
        StubURLProtocol.prime([
            .success(status: 200, body: inSnooze),
            .success(status: 200, body: closed),
            .success(status: 200, body: Data(#"{"status":"review"}"#.utf8)),
        ])
        let ordinary = try await model.savedCommitmentCard(
            messageId: messageId, cardId: ordinaryCardId, action: nil
        )
        XCTAssertEqual(ordinary?.canDone, true)
        let done = try await model.savedCommitmentCard(
            messageId: messageId, cardId: ordinaryCardId, action: .resolve
        )
        XCTAssertEqual(done?.status, .done)
        let review = try await model.savedCommitmentCard(
            messageId: messageId, cardId: ordinaryCardId, action: nil
        )
        XCTAssertEqual(review?.status, .review)
        XCTAssertEqual(StubURLProtocol.attempts, ["GET", "POST", "GET"])
        for (_, url, _, _) in StubURLProtocol.requests {
            XCTAssertEqual(URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.last,
                           URLQueryItem(name: "cardId", value: ordinaryCardId))
        }

        StubURLProtocol.prime([])
        do {
            _ = try await model.savedCommitmentCard(messageId: messageId, cardId: oldCardId, action: .resolve)
            XCTFail("A Morning card without its saved binding must not be mutable")
        } catch is CancellationError {
            XCTAssertTrue(StubURLProtocol.attempts.isEmpty)
        }
    }

    @MainActor
    func testBriefingDismissalUsesOnlyExistingScopedReadback() async throws {
        let model = try await notificationModel()
        let conversationId = notificationSideID
        let messageId = notificationOtherID
        let invoice = "bill-due:" + String(repeating: "a", count: 64)
        let message = ChatMessage(id: messageId, role: .assistant, parts: [
            .init(type: "data-card", data: .object(["kind": .string("briefing"), "id": .string("briefing-demo")])),
            .init(type: "data-card", data: .object(["kind": .string("proactive-alert"), "category": .string("email"),
                "id": .string(invoice), "title": .string("Fictional notice"), "pulseRatingAvailable": .bool(true)]))
        ])
        let conversation = notificationConversation(conversationId, messages: [message])
        StubURLProtocol.prime([.success(status: 200, body: try JSONEncoder().encode(conversation))])
        let opened = await model.openConversation(id: conversationId)
        XCTAssertTrue(opened)
        let dismissal = #"{"operationId":"00000000-0000-4000-8000-000000000001","dismissedAt":"2026-12-20T08:30:00.000Z"}"#
        for (value, conflict) in [("null", false), ("{}", false), (dismissal, true), (dismissal, false)] {
            let body = Data("""
                {"receipt":{"revision":1,"verdict":"not_useful"},"conflict":\(conflict),"dismissal":\(value)}
                """.utf8)
            StubURLProtocol.prime([.success(status: 200, body: body)])
            _ = try await model.pulseCardRating(messageId: messageId, cardId: invoice, choice: nil)
            let expected: Set<String> = value == dismissal && !conflict ? [invoice] : []
            XCTAssertEqual(model.dismissedBriefingCardIDs(for: message), expected)
            XCTAssertEqual(model.dismissedBriefingCardIDs(for: message), expected)
            XCTAssertEqual(StubURLProtocol.attempts, ["GET"])
        }
        var changed = message
        changed.parts.removeLast()
        XCTAssertTrue(model.dismissedBriefingCardIDs(for: changed).isEmpty)
        StubURLProtocol.primeBootstrap(try notificationBootstrap(owner: "replacement"))
        await model.refreshAll(reportFailure: false)
        XCTAssertTrue(model.dismissedBriefingCardIDs(for: message).isEmpty)
    }

    @MainActor
    func testSavedShipmentAndInvoiceReasonsAddressSeparateExactCards() async throws {
        let model = try await notificationModel()
        let shipment = "delivery-today:gmail:synthetic"
        let invoice = "bill-due:" + String(repeating: "a", count: 64)
        let conversationId = notificationSideID
        let messageId = notificationOtherID
        let message = ChatMessage(id: messageId, role: .assistant, parts: [shipment, invoice].map { id in
            .init(type: "data-card", data: .object([
                "kind": .string("proactive-alert"),
                "category": .string("email"),
                "id": .string(id),
                "title": .string("Fictional notice"),
                "pulseRatingAvailable": .bool(true),
            ]))
        })
        let conversation = notificationConversation(conversationId, messages: [message])
        StubURLProtocol.prime([.success(status: 200, body: try JSONEncoder().encode(conversation))])
        let opened = await model.openConversation(id: conversationId)
        XCTAssertTrue(opened)

        let receipts = [shipment, invoice].map { id in
            (id, UUID().uuidString.lowercased())
        }
        for (id, operation) in receipts {
            let state = Data("""
                {"receipt":{"revision":1,"verdict":"not_useful"},"conflict":false,
                "feedback":{"operationId":"\(operation)","reason":"wrong_or_outdated",
                "savedAt":"2027-01-12T19:30:00.000Z"}}
                """.utf8)
            StubURLProtocol.prime([.success(status: 200, body: state), .success(status: 200, body: state)])
            let choice = PulseCardRatingChoice(verdict: .notUseful, expectedRevision: 0,
                                               operationId: operation, reason: .wrongOrOutdated)
            let saved = try await model.pulseCardRating(messageId: messageId, cardId: id, choice: choice)
            let reopened = try await model.pulseCardRating(messageId: messageId, cardId: id, choice: nil)
            XCTAssertEqual(saved?.feedback?.operationId, operation)
            XCTAssertEqual(reopened?.feedback?.operationId, operation)
            XCTAssertEqual(reopened?.feedback?.reason, .wrongOrOutdated)
            XCTAssertEqual(StubURLProtocol.attempts, ["POST", "GET"])
            for (method, url, _, body) in StubURLProtocol.requests {
                XCTAssertEqual(url.path, "/api/mobile/v1/chat/pulse-rating")
                XCTAssertEqual(URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems, [
                    URLQueryItem(name: "conversationId", value: conversationId),
                    URLQueryItem(name: "messageId", value: messageId),
                    URLQueryItem(name: "cardId", value: id),
                ])
                if method == "POST" {
                    let sent = try JSONDecoder().decode([String: JSONValue].self, from: body)
                    XCTAssertEqual(sent["verdict"], .string("not_useful"))
                    XCTAssertEqual(sent["reason"], .string("wrong_or_outdated"))
                    XCTAssertEqual(sent["expectedRevision"], .number(0))
                    XCTAssertEqual(sent["operationId"], .string(operation))
                }
            }
        }
    }

    func testApprovalAndReminderNotificationShapesAreMutuallyExclusive() throws {
        let approvalCategory = NotificationManager.approvalReviewCategory
        let reminderCategory = NotificationManager.reminderOccurrenceCategory
        let review = NotificationManager.reviewApprovalsAction
        let snooze = NotificationManager.snoozeReminderOccurrenceAction
        let done = NotificationManager.doneReminderOccurrenceAction
        let operation = "reminder-occurrence:" + String(repeating: "a", count: 64)
        let doneOperation = "reminder-occurrence:" + String(repeating: "b", count: 64)
        let approval: [AnyHashable: Any] = [
            "route": "approvals", "agentId": notificationOtherID, "reviewApprovalId": notificationSideID,
        ]
        let reminder: [AnyHashable: Any] = [
            "route": "chat", "agentId": notificationOtherID,
            "conversationId": notificationPrimaryID, "messageId": notificationSideID,
            "messageKind": "reminder", "reminderSnoozeOperationId": operation,
            "reminderDoneOperationId": doneOperation,
        ]
        XCTAssertEqual(NotificationManager.responseDestination(
            review, category: approvalCategory, userInfo: approval
        )?.reviewApprovalID, notificationSideID)
        XCTAssertEqual(NotificationManager.responseDestination(
            snooze, category: reminderCategory, userInfo: reminder
        )?.reminderChoice?.operationID, operation)
        XCTAssertEqual(NotificationManager.responseDestination(
            done, category: reminderCategory, userInfo: reminder
        )?.reminderChoice?.operationID, doneOperation)
        XCTAssertEqual(NotificationManager.responseDestination(
            UNNotificationDefaultActionIdentifier, category: reminderCategory, userInfo: reminder
        )?.messageID, notificationSideID)

        for key in ["reminderSnoozeOperationId", "reminderDoneOperationId"] {
            var mixed = approval
            mixed[key] = operation
            XCTAssertNil(NotificationManager.responseDestination(review, category: approvalCategory, userInfo: mixed))
            XCTAssertNil(NotificationManager.responseDestination(
                UNNotificationDefaultActionIdentifier, category: approvalCategory, userInfo: mixed
            ))
        }
        for key in ["reviewApprovalId", "approvalId"] {
            var mixed = reminder
            mixed[key] = notificationSideID
            XCTAssertNil(NotificationManager.responseDestination(snooze, category: reminderCategory, userInfo: mixed))
            XCTAssertNil(NotificationManager.responseDestination(done, category: reminderCategory, userInfo: mixed))
            XCTAssertNil(NotificationManager.responseDestination(
                UNNotificationDefaultActionIdentifier, category: reminderCategory, userInfo: mixed
            ))
        }

        var malformed = reminder
        malformed["reminderSnoozeOperationId"] = "reminder-occurrence:invalid"
        XCTAssertNil(NotificationManager.responseDestination(snooze, category: reminderCategory, userInfo: malformed))
    }

    /// Captured from the disposable Firestore scheduler's fired Snooze follow-up
    /// via the production reminder job and fake APNs session.
    private var firedReminderFollowUpFixture: (json: String, cardID: String, parentID: String, parentOperation: String) {
        ("""
        {
          "aps": {
            "alert": {
              "title": "Fictional owner",
              "body": "Check the fictional rehearsal booking."
            },
            "sound": "default",
            "thread-id": "assistant-work",
            "category": "ASSISTANT_REMINDER_FOLLOW_UP"
          },
          "route": "chat",
          "agentId": "3ecc6504-9130-4287-989a-d74dc0c0d588",
          "reminderDoneOperationId": "reminder-occurrence:96ca310d34ac4e6e055edbd870f90ffe3198cb84ac56352f545bb8b4c2cc0613",
          "conversationId": "8282f5b7-831a-45e1-b03e-1be698ad41ed",
          "messageId": "b21c0381-6937-4247-80a1-01f035b5c972",
          "messageKind": "reminder",
          "taskId": "291f575f-ff06-464b-9a3c-aaec1291b530"
        }
        """, "reminder-fired:291f575f-ff06-464b-9a3c-aaec1291b530", "acc92818-0286-4ddb-b48f-2b5bd385ade1", "reminder-occurrence:169e4db9146c3e55766e0ae5dc11b33ccd48bebdd418167bd7ac8a7a3a218c33")
    }

    @MainActor
    func testFiredReminderFollowUpOpensExactlyAndRecoversOnlyItsDoneReceipt() async throws {
        let fixture = firedReminderFollowUpFixture
        let payload = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(fixture.json.utf8)) as? [String: Any])
        let aps = try XCTUnwrap(payload["aps"] as? [String: Any])
        let category = try XCTUnwrap(aps["category"] as? String)
        XCTAssertEqual(category, NotificationManager.reminderFollowUpCategory)
        let owner = try XCTUnwrap(payload["agentId"] as? String)
        let chat = try XCTUnwrap(payload["conversationId"] as? String)
        let messageID = try XCTUnwrap(payload["messageId"] as? String)
        let operation = try XCTUnwrap(payload["reminderDoneOperationId"] as? String)
        let title = try XCTUnwrap((aps["alert"] as? [String: String])?["body"])
        XCTAssertNotEqual(messageID, fixture.parentID)
        XCTAssertNotEqual(operation, fixture.parentOperation)
        XCTAssertNil(payload["reminderSnoozeOperationId"])

        let action = NotificationManager.doneReminderOccurrenceAction
        let center = UNUserNotificationCenter.current()
        let previousDelegate = center.delegate
        let manager = NotificationManager(center: center)
        defer { center.delegate = previousDelegate }
        func destination(_ action: String, _ info: [String: Any]) async throws -> AssistantNotificationDestination {
            await manager.handleResponse(actionIdentifier: action, userInfo: info, category: category)
            let selected = try XCTUnwrap(manager.pendingDestination)
            manager.consumePendingDestination(selected)
            return selected
        }
        let open = try await destination(UNNotificationDefaultActionIdentifier, payload)
        let done = try await destination(action, payload)
        XCTAssertNil(open.reminderChoice)
        XCTAssertEqual(done.reminderChoice?.messageID, messageID)
        XCTAssertEqual(done.reminderChoice?.operationID, operation)
        XCTAssertNil(NotificationManager.responseDestination(
            NotificationManager.snoozeReminderOccurrenceAction, category: category, userInfo: payload
        ))
        for key in ["reminderSnoozeOperationId", "approvalId", "invoiceSnoozeCardId"] {
            var mixed = payload
            mixed[key] = operation
            await manager.handleResponse(actionIdentifier: action, userInfo: mixed, category: category)
            XCTAssertNil(manager.pendingDestination)
        }

        let model = AppModel(apiClient: makeClient())
        model.scenePhaseDidChange(.background)
        StubURLProtocol.prime([])
        await model.openNotificationDestination(open)
        XCTAssertTrue(StubURLProtocol.attempts.isEmpty)

        let child = ChatMessage(id: messageID, role: .assistant, parts: [
            .init(type: "text", text: title),
            .init(type: "data-card", data: .object([
                "kind": .string("proactive-alert"), "category": .string("commitment"),
                "id": .string(fixture.cardID), "title": .string(title),
            ])),
        ])
        // Snoozing can leave two messages with identical text. Identity must win.
        let parent = ChatMessage(id: fixture.parentID, role: .assistant, parts: [.init(type: "text", text: title)])
        var conversation = notificationConversation(chat, messages: [parent, child])
        conversation.notificationMessageId = messageID
        let savedChat = try JSONEncoder().encode(conversation)
        let chatPath = "/api/mobile/v1/chats/\(chat)"
        StubURLProtocol.prime([], paths: [
            "/api/mobile/v1/bootstrap": [.success(status: 200, body: try notificationBootstrap(owner: owner))],
            "/api/mobile/v1/overview": [.success(status: 401, body: Data())],
            chatPath: [.success(status: 200, body: savedChat)],
        ])
        await model.refreshAll(reportFailure: false)
        XCTAssertEqual(model.conversationId, chat)
        let firstFocus = try XCTUnwrap(model.notificationMessageFocus)
        XCTAssertEqual(firstFocus.messageID, messageID)

        func assertTransport(path: String, query: [URLQueryItem], methods: [String]) throws {
            XCTAssertEqual(StubURLProtocol.attempts, methods)
            for (method, url, headers, body) in StubURLProtocol.requests {
                XCTAssertEqual(url.path, path)
                let params = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems
                let recovery = method == "GET" && path == "/api/mobile/v1/chat/reminder-occurrence" &&
                    !query.contains { $0.name == "cardId" }
                XCTAssertEqual(params, query + (recovery ? [.init(name: "operationId", value: operation)] : []))
                XCTAssertEqual(headers.first { $0.key.caseInsensitiveCompare("Authorization") == .orderedSame }?.value,
                               "Bearer t")
                if method == "POST" {
                    XCTAssertEqual(try JSONDecoder().decode([String: String].self, from: body),
                                   ["decision": "done", "operationId": operation])
                }
            }
        }
        let decisionPath = "/api/mobile/v1/chat/reminder-occurrence"
        let target = [URLQueryItem(name: "conversationId", value: chat), .init(name: "messageId", value: messageID)]
        let absent = StubURLProtocol.Outcome.success(status: 404, body: Data(#"{"error":"not_found"}"#.utf8))
        func receipt(_ id: String) -> StubURLProtocol.Outcome {
            .success(status: 200, body: Data("""
            {"decision":"done","operationId":"\(id)","wakeAt":null}
            """.utf8))
        }
        StubURLProtocol.prime([.failure(URLError(.networkConnectionLost)), receipt(operation)])
        await model.openNotificationDestination(done)
        XCTAssertEqual(model.notificationReminderFeedback, "Reminder marked done.")
        try assertTransport(path: decisionPath, query: target, methods: ["POST", "GET"])

        StubURLProtocol.prime([receipt(operation)])
        await model.openNotificationDestination(done)
        XCTAssertEqual(model.notificationReminderFeedback, "Reminder marked done.")
        try assertTransport(path: decisionPath, query: target, methods: ["POST"])

        StubURLProtocol.prime([.success(status: 200, body: savedChat)])
        await model.openNotificationDestination(open)
        XCTAssertEqual(model.notificationMessageFocus?.messageID, messageID)
        XCTAssertNotEqual(model.notificationMessageFocus, firstFocus)
        try assertTransport(path: chatPath, query: [
            .init(name: "messageId", value: messageID), .init(name: "messageKind", value: "reminder"),
            .init(name: "agentId", value: owner),
        ], methods: ["GET"])

        let doneCard = Data(#"{"state":{"status":"done"},"writesPaused":false,"confirmed":false}"#.utf8)
        StubURLProtocol.prime([.success(status: 200, body: doneCard)])
        let reopened = try await model.savedReminderOccurrence(messageId: messageID, cardId: fixture.cardID, decision: nil)
        XCTAssertEqual(reopened?.state.status, .done)
        try assertTransport(path: decisionPath, query: target + [.init(name: "cardId", value: fixture.cardID)], methods: ["GET"])

        var foreign = payload
        foreign["agentId"] = "00000000-0000-4000-8000-000000000040"
        model.notificationReminderFeedback = nil
        StubURLProtocol.prime([])
        await model.openNotificationDestination(try await destination(action, foreign))
        XCTAssertTrue(StubURLProtocol.attempts.isEmpty)
        XCTAssertNil(model.notificationReminderFeedback)

        StubURLProtocol.prime([absent])
        await model.openNotificationDestination(done)
        XCTAssertEqual(model.notificationReminderFeedback,
                       "This reminder change is unavailable. Open the saved reminder to review it.")
        try assertTransport(path: decisionPath, query: target, methods: ["POST"])

        StubURLProtocol.prime([.failure(URLError(.networkConnectionLost)), receipt(fixture.parentOperation)])
        await model.openNotificationDestination(done)
        XCTAssertEqual(model.notificationReminderFeedback, "The reminder change couldn’t be confirmed.")
        try assertTransport(path: decisionPath, query: target, methods: ["POST", "GET"])

        model.present(.settings)
        StubURLProtocol.prime([absent])
        await model.openNotificationDestination(open)
        XCTAssertEqual(model.presentedRoute, .settings)
        XCTAssertNil(model.notificationMessageFocus)
        XCTAssertEqual(StubURLProtocol.attempts, ["GET"])
    }

    @MainActor
    func testOnlyAttentionCategoryCanDispatchInlineApprovalDecisions() async throws {
        let center = UNUserNotificationCenter.current()
        let previousDelegate = center.delegate
        let manager = NotificationManager(center: center)
        defer { center.delegate = previousDelegate }
        let owner = notificationOwner
        let approvalID = notificationSideID
        let payload: [AnyHashable: Any] = [
            "route": "approvals", "agentId": owner, "approvalId": approvalID,
        ]
        var decisions: [String] = []
        manager.approvalDecisionHandler = { id, decision, ownerID in
            XCTAssertEqual(id, approvalID)
            XCTAssertEqual(ownerID, owner)
            decisions.append(decision)
            return true
        }
        let otherCategories = [
            "", NotificationManager.updateCategory, NotificationManager.approvalReviewCategory,
            NotificationManager.shipmentCategory, NotificationManager.commitmentCategory,
            NotificationManager.snoozableCommitmentCategory, NotificationManager.mailObligationCategory,
            NotificationManager.reminderOccurrenceCategory, NotificationManager.reminderFollowUpCategory,
            NotificationManager.invoiceSnoozeCategory, NotificationManager.pulseReviewCategory,
        ]
        for action in [NotificationManager.approveAction, NotificationManager.denyAction] {
            for category in otherCategories {
                await manager.handleResponse(actionIdentifier: action, userInfo: payload, category: category)
                XCTAssertNil(manager.pendingDestination, category)
            }
            for requiredKey in ["agentId", "approvalId", "route"] {
                var incomplete = payload
                incomplete.removeValue(forKey: requiredKey)
                await manager.handleResponse(
                    actionIdentifier: action, userInfo: incomplete, category: NotificationManager.attentionCategory
                )
                XCTAssertNil(manager.pendingDestination, requiredKey)
            }
        }
        for action in [UNNotificationDismissActionIdentifier, "UNKNOWN_SYNTHETIC_ACTION"] {
            await manager.handleResponse(
                actionIdentifier: action, userInfo: payload, category: NotificationManager.updateCategory
            )
            XCTAssertNil(manager.pendingDestination)
        }
        XCTAssertTrue(decisions.isEmpty)

        for action in [NotificationManager.approveAction, NotificationManager.denyAction] {
            await manager.handleResponse(
                actionIdentifier: action, userInfo: payload, category: NotificationManager.attentionCategory
            )
            XCTAssertNil(manager.pendingDestination)
        }
        XCTAssertEqual(decisions, ["approved", "denied"])

        await manager.handleResponse(
            actionIdentifier: UNNotificationDefaultActionIdentifier,
            userInfo: ["route": "chat", "agentId": owner], category: NotificationManager.updateCategory
        )
        XCTAssertEqual(manager.pendingDestination?.route, .chat)
        XCTAssertEqual(decisions, ["approved", "denied"])
    }

    @MainActor
    func testTargetlessPushesKeepTheirSignedInDestinations() async throws {
        let model = try await notificationModel()
        let owner = ["agentId": notificationOwner]
        let approval = try XCTUnwrap(NotificationManager.responseDestination(
            NotificationManager.reviewApprovalsAction, category: NotificationManager.approvalReviewCategory,
            userInfo: owner.merging(["route": "approvals"]) { current, _ in current }
        ))
        let canary = try XCTUnwrap(NotificationManager.responseDestination(
            UNNotificationDefaultActionIdentifier, category: "ASSISTANT_UPDATE",
            userInfo: owner.merging(["route": "settings", "section": "noticing"]) { current, _ in current }
        ))
        await model.openNotificationDestination(approval)
        XCTAssertEqual(model.navigationPath, [.route(.approvals)])
        await model.openNotificationDestination(canary)
        XCTAssertEqual(model.navigationPath, [.route(.noticing)])

        // Watchdog and ordinary targetless updates share the primary Chat entry point.
        let chat = try XCTUnwrap(NotificationManager.responseDestination(
            UNNotificationDefaultActionIdentifier, category: "ASSISTANT_UPDATE",
            userInfo: owner.merging(["route": "chat"]) { current, _ in current }
        ))
        for _ in ["watchdog", "update"] {
            model.present(.noticing)
            StubURLProtocol.prime([.success(status: 200, body: try JSONEncoder().encode(notificationConversation(notificationPrimaryID)))])
            await model.openNotificationDestination(chat)
            XCTAssertEqual(model.navigationPath, [])
            XCTAssertEqual(model.conversationId, notificationPrimaryID)
            XCTAssertEqual(StubURLProtocol.attempts, ["GET"])
        }
    }

    @MainActor
    func testLegacyChatNotificationReturnsToMainConversationFromASideChat() async throws {
        let model = try await notificationModel()
        StubURLProtocol.prime([.success(status: 200, body: try JSONEncoder().encode(notificationConversation(notificationSideID)))])
        let opened = await model.openConversation(id: notificationSideID)
        XCTAssertTrue(opened)
        StubURLProtocol.prime([.success(status: 200, body: try JSONEncoder().encode(notificationConversation(notificationPrimaryID)))])
        await model.openNotificationDestination(try notificationDestination())
        XCTAssertEqual(model.conversationId, notificationPrimaryID)
        XCTAssertEqual(StubURLProtocol.urls.first?.path, "/api/mobile/v1/chats/\(notificationPrimaryID)")
    }

    @MainActor
    func testNotificationFromAnotherOwnerDoesNotFetchOrNavigate() async throws {
        let model = try await notificationModel()
        model.present(.settings)
        StubURLProtocol.prime([])
        await model.openNotificationDestination(try notificationDestination(conversation: notificationSideID, owner: "foreign-owner"))
        XCTAssertTrue(StubURLProtocol.attempts.isEmpty)
        XCTAssertEqual(model.presentedRoute, .settings)
        XCTAssertEqual(model.conversationId, notificationPrimaryID)
    }

    @MainActor
    func testMissingForeignAndMismatchedNotificationConversationFallsBackToAuthenticatedMainThread() async throws {
        for response in [
            StubURLProtocol.Outcome.success(status: 404, body: Data(#"{"error":"Conversation not found"}"#.utf8)),
            .success(status: 200, body: try JSONEncoder().encode(notificationConversation(notificationOtherID))),
        ] {
            let model = try await notificationModel()
            StubURLProtocol.prime([response])
            await model.openNotificationDestination(try notificationDestination(conversation: notificationSideID, owner: notificationOwner))
            XCTAssertEqual(model.conversationId, notificationPrimaryID)
            XCTAssertEqual(model.errorMessage, "Couldn’t open that conversation. Showing your main conversation.")
            XCTAssertEqual(StubURLProtocol.urls.first?.path, "/api/mobile/v1/chats/\(notificationSideID)")
        }
    }

    @MainActor
    func testNewerNotificationOpensAfterPendingCommitmentReceipt() async throws {
        let receiptPath = "/api/mobile/v1/memory/commitments"
        let chatPath = "/api/mobile/v1/chats/\(notificationOtherID)"
        defer { StubURLProtocol.retireHeldResponse(path: receiptPath, testCaseID: testCaseID) }
        let messageID = "00000000-0000-4000-8000-000000000043"
        let message = ChatMessage(id: messageID, role: .assistant, parts: [
            .init(type: "text", text: "Would you like to remember the library hours?"),
            .init(type: "data-curiosity-notice", data: .object(["id": .string(messageID)])),
        ])
        var view = notificationConversation(notificationOtherID, messages: [message])
        view.notificationMessageId = message.id
        let newer = try XCTUnwrap(NotificationManager.responseDestination(
            UNNotificationDefaultActionIdentifier, category: NotificationManager.updateCategory,
            userInfo: ["route": "chat", "agentId": notificationOwner, "conversationId": notificationOtherID,
                       "messageId": message.id, "messageKind": "graph-curiosity"]
        ))

        for action in [CommitmentReminderDecision.Action.snooze, .resolve] {
            let model = try await notificationModel()
            let first = try XCTUnwrap(NotificationManager.responseDestination(
                action == .snooze ? NotificationManager.snoozeCommitmentAction : NotificationManager.resolveCommitmentAction,
                category: NotificationManager.snoozableCommitmentCategory,
                userInfo: ["route": "chat", "agentId": notificationOwner, "conversationId": notificationSideID,
                           "commitmentMessageId": pulseNotificationMessageID, "commitmentId": pulseNotificationSiblingID,
                           "commitmentDueAt": "2026-12-20T19:30:00.000Z", "commitmentExpectedUpdatedAt": "2026-10-01T00:00:00.000Z",
                           action.operationKey: UUID().uuidString]
            ))
            let held = expectation(description: "Waiting for the \(action.rawValue) receipt")
            // A missing receipt must not trigger a stale POST. An existing receipt
            // must not display old feedback over the newer notification.
            var receipt = try XCTUnwrap(first.commitmentDecision).fields
            receipt["status"] = "resolved"
            receipt["resolvedAt"] = "2026-11-26T07:45:00Z"
            let saved = try JSONEncoder().encode(receipt)
            let body = action == .snooze ? Data(#"{"error":"not_found"}"#.utf8) : saved
            StubURLProtocol.prime([], paths: [
                receiptPath: [.held(status: action == .snooze ? 404 : 200, body: body, didHold: held)],
                chatPath: [.success(status: 200, body: try JSONEncoder().encode(view))],
            ])
            let earlier = Task { await model.openNotificationDestination(first) }
            await fulfillment(of: [held], timeout: 10)
            guard StubURLProtocol.isHoldingResponse(path: receiptPath) else {
                earlier.cancel()
                return XCTFail("Commitment receipt did not reach the held response")
            }
            await model.openNotificationDestination(newer)
            XCTAssertEqual(StubURLProtocol.urls.map(\.path), [receiptPath])
            StubURLProtocol.releaseHeldResponse(path: receiptPath)
            await earlier.value
            XCTAssertEqual(StubURLProtocol.attempts, ["GET", "GET"])
            XCTAssertEqual(StubURLProtocol.urls.map(\.path), [receiptPath, chatPath])
            XCTAssertEqual(model.conversationId, notificationOtherID)
            XCTAssertEqual(model.notificationMessageFocus?.messageID, message.id)
            XCTAssertNil(model.commitmentNotificationFeedback)
        }
    }

    @MainActor
    func testNewerNotificationWinsOverASlowEarlierDestination() async throws {
        let model = try await notificationModel()
        StubURLProtocol.prime([
            .delayed(after: 0.05, status: 200, body: try JSONEncoder().encode(notificationConversation(notificationSideID))),
            .success(status: 200, body: try JSONEncoder().encode(notificationConversation(notificationOtherID))),
        ])
        let first = try notificationDestination(conversation: notificationSideID, owner: notificationOwner)
        let earlier = Task { await model.openNotificationDestination(first) }
        while StubURLProtocol.attempts.isEmpty { await Task.yield() }
        await model.openNotificationDestination(try notificationDestination(conversation: notificationOtherID, owner: notificationOwner))
        await earlier.value
        XCTAssertEqual(model.conversationId, notificationOtherID)
        XCTAssertEqual(StubURLProtocol.urls.map(\.path), ["/api/mobile/v1/chats/\(notificationSideID)", "/api/mobile/v1/chats/\(notificationOtherID)"])
    }

    @MainActor
    func testExplicitChatSelectionWinsOverASlowNotification() async throws {
        let model = try await notificationModel()
        StubURLProtocol.prime([
            .delayed(after: 0.05, status: 200, body: try JSONEncoder().encode(notificationConversation(notificationSideID))),
            .success(status: 200, body: try JSONEncoder().encode(notificationConversation(notificationOtherID))),
        ])
        let destination = try notificationDestination(conversation: notificationSideID, owner: notificationOwner)
        let opening = Task { await model.openNotificationDestination(destination) }
        while StubURLProtocol.attempts.isEmpty { await Task.yield() }
        let opened = await model.openConversation(id: notificationOtherID)
        XCTAssertTrue(opened)
        await opening.value
        XCTAssertEqual(model.conversationId, notificationOtherID)
    }

    @MainActor
    func testManualPageAndBackNavigationWinOverASlowNotification() async throws {
        for returnToChat in [false, true] {
            let model = try await notificationModel()
            model.present(.activity)
            StubURLProtocol.prime([
                .delayed(after: 0.05, status: 200, body: try JSONEncoder().encode(notificationConversation(notificationSideID))),
            ])
            let destination = try notificationDestination(conversation: notificationSideID, owner: notificationOwner)
            let opening = Task { await model.openNotificationDestination(destination) }
            while StubURLProtocol.attempts.isEmpty { await Task.yield() }
            if returnToChat {
                model.navigationPath.removeLast()
            } else {
                model.present(.settings)
            }
            await opening.value
            XCTAssertEqual(model.conversationId, notificationPrimaryID, "A delayed notice cannot change the owner's current thread")
            XCTAssertEqual(model.presentedRoute, returnToChat ? nil : .settings)
        }
    }

    @MainActor
    func testOldIdleReplyCannotMergeRowsOrCursorIntoANotificationConversation() async throws {
        let model = try await notificationModel()
        model.scenePhaseDidChange(.active)
        defer { model.scenePhaseDidChange(.background) }
        let oldReply = ChatMessage(id: "old-thread-reply", role: .assistant,
            parts: [.init(type: "text", text: "This belongs to the old thread")])
        let updates = ChatUpdates(taskStatus: nil, messages: [oldReply], refreshed: [], superseded: nil,
            nextCursor: "old-thread-cursor", hasMore: false, activity: [])
        // Foreground calendar sync runs independently of this held chat read.
        // Keep response bodies and the start barrier tied to their endpoints.
        StubURLProtocol.prime([], paths: [
            "/api/mobile/v1/chat/status": [
                .held(status: 200, body: try JSONEncoder().encode(updates))
            ],
            "/api/mobile/v1/chats/\(notificationSideID)": [
                .success(status: 200, body: try JSONEncoder().encode(notificationConversation(notificationSideID)))
            ],
        ])
        // This separate task deliberately remains uncancelled. The result
        // fence must protect a changed thread even if cancellation loses.
        let heldRead = Task { await model.refreshIdleConversation() }
        let heldDeadline = ContinuousClock.now.advanced(by: .seconds(2))
        while !StubURLProtocol.isHoldingResponse(path: "/api/mobile/v1/chat/status"), ContinuousClock.now < heldDeadline {
            await Task.yield()
        }
        XCTAssertTrue(StubURLProtocol.isHoldingResponse(path: "/api/mobile/v1/chat/status"))
        await model.openNotificationDestination(try notificationDestination(conversation: notificationSideID, owner: notificationOwner))
        StubURLProtocol.releaseHeldResponse(path: "/api/mobile/v1/chat/status")
        let changed = await heldRead.value
        XCTAssertNil(changed)
        XCTAssertEqual(model.conversationId, notificationSideID)
        XCTAssertFalse(model.messages.contains(where: { $0.id == oldReply.id }))

        let quiet = ChatUpdates(taskStatus: nil, messages: [], refreshed: [], superseded: nil,
            nextCursor: nil, hasMore: false, activity: [])
        StubURLProtocol.prime([], paths: [
            "/api/mobile/v1/chat/status": [.success(status: 200, body: try JSONEncoder().encode(quiet))]
        ])
        let currentChanged = await model.refreshIdleConversation()
        XCTAssertEqual(currentChanged, false)
        let statusURL = try XCTUnwrap(StubURLProtocol.urls.first(where: { $0.path == "/api/mobile/v1/chat/status" }))
        let components = try XCTUnwrap(URLComponents(url: statusURL, resolvingAgainstBaseURL: false))
        XCTAssertEqual(components.queryItems?.first(where: { $0.name == "conversationId" })?.value, notificationSideID)
        XCTAssertNil(components.queryItems?.first(where: { $0.name == "cursor" }), "An old poll cannot replace the new thread's cursor")
    }

    @MainActor
    func testSlowManualConversationCannotReplaceANewerNoticePageOrBackAction() async throws {
        for newerAction in ["notice", "page", "back"] {
            let model = try await notificationModel()
            model.present(.activity)
            StubURLProtocol.prime([
                .delayed(after: 0.05, status: 200, body: try JSONEncoder().encode(notificationConversation(notificationSideID))),
                .success(status: 200, body: try JSONEncoder().encode(notificationConversation(notificationOtherID))),
            ])
            let manualOpen = Task { await model.openConversation(id: notificationSideID) }
            while StubURLProtocol.attempts.isEmpty { await Task.yield() }
            switch newerAction {
            case "notice":
                await model.openNotificationDestination(try notificationDestination(conversation: notificationOtherID, owner: notificationOwner))
            case "page": model.present(.settings)
            default: model.navigationPath.removeLast()
            }
            let opened = await manualOpen.value
            XCTAssertFalse(opened, "A superseded manual request must not report an applied destination")
            XCTAssertEqual(model.conversationId, newerAction == "notice" ? notificationOtherID : notificationPrimaryID)
            XCTAssertEqual(model.presentedRoute, newerAction == "page" ? .settings : nil)
            XCTAssertNil(model.errorMessage)
        }
    }
}

// A completed mutation may still belong to a conversation the owner has left.
extension APIClientRetryTests {
    @MainActor
    func testActiveReplyBlocksCreationAndModelChangeBeforeNetworkWork() async throws {
        let model = try await notificationModel()
        StubURLProtocol.prime([.stream(body: Data())])
        model.send("Keep working on this")
        while StubURLProtocol.attempts.isEmpty { await Task.yield() }
        XCTAssertTrue(model.isSending)
        let created = await model.createConversation()
        let changed = await model.changeConversationModel("candidate-model")
        XCTAssertFalse(created)
        XCTAssertFalse(changed)
        XCTAssertEqual(model.conversationId, notificationPrimaryID)
        XCTAssertEqual(StubURLProtocol.attempts, ["POST"], "The active reply is the only request; no stranded chat or model mutation is created")
        model.cancelSend()
    }

    @MainActor
    func testLateHideCannotRestoreOldTextOrUndoIntoAnotherConversation() async throws {
        for status in [200, 500] {
            let model = try await notificationModel()
            let original = try XCTUnwrap(model.messages.first)
            let body = Data((status == 200 ? #"{"ok":true}"# : #"{"error":"Hide failed"}"#).utf8)
            StubURLProtocol.prime([
                .delayed(after: 0.05, status: status, body: body),
                .success(status: 200, body: try JSONEncoder().encode(notificationConversation(notificationSideID))),
            ])
            let hiding = Task { await model.hideMessage(original) }
            while StubURLProtocol.attempts.isEmpty { await Task.yield() }
            XCTAssertFalse(model.messages.contains(where: { $0.id == original.id }))
            let opened = await model.openConversation(id: notificationSideID)
            XCTAssertTrue(opened)
            await hiding.value
            XCTAssertEqual(model.conversationId, notificationSideID)
            XCTAssertEqual(model.messages.map(\.id), notificationConversation(notificationSideID).messages.map(\.id))
            XCTAssertNil(model.hiddenMessageUndo, "An old successful hide cannot offer undo in the new conversation")
            XCTAssertNil(model.errorMessage, "An old failure cannot become the new conversation’s error")
            XCTAssertEqual(StubURLProtocol.attempts, ["POST", "GET"])
        }
    }

    @MainActor
    func testRejectedHideStillRestoresTheCurrentConversation() async throws {
        let model = try await notificationModel()
        let original = model.messages
        StubURLProtocol.prime([.success(status: 500, body: Data(#"{"error":"Hide failed"}"#.utf8))])
        await model.hideMessage(try XCTUnwrap(original.first))
        XCTAssertEqual(model.messages, original)
        XCTAssertNil(model.hiddenMessageUndo)
        XCTAssertNotNil(model.errorMessage)
        XCTAssertEqual(StubURLProtocol.attempts, ["POST"])
    }

    @MainActor
    func testDelayedUndoReadCannotReplaceConversationOpenedWhileItWasPending() async throws {
        let model = try await notificationModel()
        let primaryMessage = try XCTUnwrap(model.messages.first)
        let primaryMessagePath = "/api/mobile/v1/chats/\(notificationPrimaryID)/messages/\(primaryMessage.id)"
        let delayedOldConversation = try JSONEncoder().encode(notificationConversation(notificationPrimaryID))
        let sideConversation = try JSONEncoder().encode(notificationConversation(notificationSideID))
        StubURLProtocol.prime([], paths: [
            primaryMessagePath: [
                .success(status: 200, body: Data(#"{"ok":true}"#.utf8)),
                .success(status: 200, body: Data(#"{"ok":true}"#.utf8)),
            ],
            "/api/mobile/v1/chats/\(notificationPrimaryID)": [
                .delayed(after: 0.15, status: 200, body: delayedOldConversation),
            ],
            "/api/mobile/v1/chats/\(notificationSideID)": [
                .success(status: 200, body: sideConversation),
            ],
        ])

        await model.hideMessage(primaryMessage)
        XCTAssertNotNil(model.hiddenMessageUndo)
        let undoing = Task { await model.undoHiddenMessage() }
        while !StubURLProtocol.urls.contains(where: { $0.path == "/api/mobile/v1/chats/\(notificationPrimaryID)" }) {
            await Task.yield()
        }

        let opened = await model.openConversation(id: notificationSideID)
        XCTAssertTrue(opened)
        await undoing.value

        XCTAssertEqual(model.conversationId, notificationSideID)
        XCTAssertEqual(model.messages.map(\.id), notificationConversation(notificationSideID).messages.map(\.id))
        XCTAssertEqual(StubURLProtocol.urls.filter { $0.path.hasSuffix("/messages/\(primaryMessage.id)") }.count, 2,
            "Undo still completes its server mutation even when its old read is no longer allowed to publish")
    }

    @MainActor
    func testSlowModelChangeCannotReopenAConversationAfterEitherNetworkPhase() async throws {
        for slowPhase in ["write", "read"] {
            let model = try await notificationModel()
            var outcomes: [StubURLProtocol.Outcome] = slowPhase == "write"
                ? [.delayed(after: 0.05, status: 200, body: Data(#"{"ok":true}"#.utf8))]
                : [.success(status: 200, body: Data(#"{"ok":true}"#.utf8)),
                   .delayed(after: 0.05, status: 200, body: try JSONEncoder().encode(notificationConversation(notificationPrimaryID)))]
            outcomes.append(.success(status: 200, body: try JSONEncoder().encode(notificationConversation(notificationSideID))))
            StubURLProtocol.prime(outcomes)
            let changing = Task { await model.changeConversationModel("candidate-model") }
            let expectedRequests = slowPhase == "write" ? 1 : 2
            while StubURLProtocol.attempts.count < expectedRequests { await Task.yield() }
            let opened = await model.openConversation(id: notificationSideID)
            XCTAssertTrue(opened)
            let changed = await changing.value
            XCTAssertFalse(changed, "A committed old mutation cannot report a newly applied view")
            XCTAssertEqual(model.conversationId, notificationSideID)
            XCTAssertEqual(model.messages.map(\.id), notificationConversation(notificationSideID).messages.map(\.id))
            XCTAssertNil(model.errorMessage)
            XCTAssertEqual(StubURLProtocol.attempts, slowPhase == "write" ? ["POST", "GET"] : ["POST", "GET", "GET"])
        }
    }

    @MainActor
    func testAReplyStartedDuringAModelChangeKeepsItsStream() async throws {
        for slowPhase in ["write", "read"] {
            let iterationID = "\(testCaseID)-reply-model-change-\(slowPhase)-\(UUID().uuidString)"
            StubURLProtocol.beginTestCase(iterationID)
            let (client, session) = makeClient(requestScopeID: iterationID)
            let model = AppModel(apiClient: client)
            model.scenePhaseDidChange(.background)
            StubURLProtocol.primeBootstrap(try notificationBootstrap())
            await model.refreshAll(reportFailure: false)
            XCTAssertNotNil(model.bootstrap)

            let conversationPath = "/api/mobile/v1/chats/\(notificationPrimaryID)"
            let chatPath = "/api/mobile/v1/chat"
            let cancelPath = "/api/mobile/v1/chat/cancel"
            let updateAndReadOutcomes: [StubURLProtocol.Outcome] = slowPhase == "write"
                ? [.held(status: 200, body: Data(#"{"ok":true}"#.utf8))]
                : [.success(status: 200, body: Data(#"{"ok":true}"#.utf8)),
                   .held(status: 200, body: try JSONEncoder().encode(notificationConversation(notificationPrimaryID)))]
            StubURLProtocol.prime([], paths: [
                conversationPath: updateAndReadOutcomes,
                chatPath: [.stream(body: Data())],
                cancelPath: [.terminalOperationCancellation(
                    status: 200,
                    outcome: "cancelled",
                    taskId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
                    taskStatus: "cancelled",
                    transitioned: true
                )],
            ])

            let changing = Task { await model.changeConversationModel("candidate-model") }
            let heldDeadline = ContinuousClock.now + .seconds(2)
            while !StubURLProtocol.isHoldingResponse(path: conversationPath), ContinuousClock.now < heldDeadline {
                await Task.yield()
            }
            XCTAssertTrue(StubURLProtocol.isHoldingResponse(path: conversationPath), "The selected model-change phase must be held before the reply starts")

            model.send("A new request while the picker is waiting")

            let streamDeadline = ContinuousClock.now + .seconds(2)
            var readyStream: (operationID: String, authorization: String)?
            while readyStream == nil, ContinuousClock.now < streamDeadline {
                for request in StubURLProtocol.requests where request.1.path == chatPath {
                    let payload = try? JSONSerialization.jsonObject(with: request.3) as? [String: Any]
                    let operationID = payload?["clientOperationId"] as? String
                    let authorization = request.2.first(where: { $0.key.caseInsensitiveCompare("authorization") == .orderedSame })?.value
                    if let operationID, let authorization,
                       StubURLProtocol.isStreamReady(operationId: operationID, authorization: authorization) {
                        readyStream = (operationID, authorization)
                        break
                    }
                }
                if readyStream == nil { await Task.yield() }
            }
            XCTAssertNotNil(readyStream, "The new reply's stream must be ready before the older model-change response is released")
            XCTAssertTrue(StubURLProtocol.requests.contains(where: {
                $0.1.path == conversationPath && $0.0 == (slowPhase == "write" ? "POST" : "GET")
            }))
            XCTAssertTrue(StubURLProtocol.requests.contains(where: { $0.1.path == chatPath && $0.0 == "POST" }),
                          "The streaming outcome must route to the chat endpoint")

            StubURLProtocol.releaseHeldResponse(path: conversationPath)
            let changed = await changing.value
            XCTAssertFalse(changed)
            XCTAssertTrue(model.isSending)
            XCTAssertTrue(model.messages.contains(where: { $0.id.hasPrefix("stream-") }), "A late model refresh cannot throw away the new stream")
            XCTAssertTrue(model.messages.contains(where: { $0.role == .user && $0.text == "A new request while the picker is waiting" }))
            XCTAssertNil(model.errorMessage)

            model.cancelSend()
            let cancellationDeadline = ContinuousClock.now + .seconds(2)
            while model.hasUnresolvedTurn, ContinuousClock.now < cancellationDeadline {
                try await Task.sleep(for: .milliseconds(10))
            }
            XCTAssertFalse(model.hasUnresolvedTurn, "The fixture's terminal cancellation receipt settles the turn before cleanup")
            XCTAssertFalse(model.isSending)
            if let readyStream {
                StubURLProtocol.cancelStream(operationId: readyStream.operationID, authorization: readyStream.authorization)
            }
            let didDrain = await cancelAndDrain(session, invalidate: false)
            XCTAssertTrue(didDrain, "The iteration's URLSession must drain before the next prime")
            StubURLProtocol.endTestCase(iterationID)
        }
    }

    @MainActor
    func testAReplyStartedDuringConversationOpeningOrCreationKeepsItsThread() async throws {
        for action in ["open", "create"] {
            for status in [200, 500] {
                let iterationID = "\(testCaseID)-reply-opening-\(action)-\(status)-\(UUID().uuidString)"
                StubURLProtocol.beginTestCase(iterationID)
                let (client, session) = makeClient(requestScopeID: iterationID)
                let model = AppModel(apiClient: client)
                model.scenePhaseDidChange(.background)
                StubURLProtocol.primeBootstrap(try notificationBootstrap())
                await model.refreshAll(reportFailure: false)
                XCTAssertNotNil(model.bootstrap)

                let body = status == 500 ? Data(#"{"error":"Request failed"}"#.utf8)
                    : action == "create" ? Data("{\"conversationId\":\"\(notificationSideID)\"}".utf8)
                    : try JSONEncoder().encode(notificationConversation(notificationSideID))
                let oldPath = action == "open"
                    ? "/api/mobile/v1/chats/\(notificationSideID)"
                    : "/api/mobile/v1/chats"
                let chatPath = "/api/mobile/v1/chat"
                StubURLProtocol.prime([], paths: [
                    oldPath: [.held(status: status, body: body)],
                    chatPath: [.stream(body: Data())],
                    "/api/mobile/v1/chat/cancel": [
                        .terminalOperationCancellation(status: 200, outcome: "cancelled",
                            taskId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
                            taskStatus: "cancelled", transitioned: true)
                    ],
                ])
                let opening = Task {
                    action == "open" ? await model.openConversation(id: notificationSideID) : await model.createConversation()
                }
                let heldDeadline = ContinuousClock.now + .seconds(2)
                while !StubURLProtocol.isHoldingResponse(path: oldPath), ContinuousClock.now < heldDeadline {
                    await Task.yield()
                }
                XCTAssertTrue(StubURLProtocol.isHoldingResponse(path: oldPath), "The older navigation request must be held before the reply starts")

                model.send("Keep this reply in the original conversation")
                let streamDeadline = ContinuousClock.now + .seconds(2)
                var readyStream: (operationID: String, authorization: String)?
                while readyStream == nil, ContinuousClock.now < streamDeadline {
                    for request in StubURLProtocol.requests where request.1.path == chatPath {
                        let payload = try? JSONSerialization.jsonObject(with: request.3) as? [String: Any]
                        let operationID = payload?["clientOperationId"] as? String
                        let authorization = request.2.first(where: { $0.key.caseInsensitiveCompare("authorization") == .orderedSame })?.value
                        if let operationID, let authorization,
                           StubURLProtocol.isStreamReady(operationId: operationID, authorization: authorization) {
                            readyStream = (operationID, authorization)
                            break
                        }
                    }
                    if readyStream == nil { await Task.yield() }
                }
                XCTAssertNotNil(readyStream, "The new chat stream must be active before releasing the older request")
                XCTAssertTrue(StubURLProtocol.requests.contains(where: { $0.1.path == oldPath && $0.0 == (action == "open" ? "GET" : "POST") }))
                XCTAssertTrue(StubURLProtocol.requests.contains(where: { $0.1.path == chatPath && $0.0 == "POST" }), "The stream outcome must route to the chat endpoint")

                StubURLProtocol.releaseHeldResponse(path: oldPath)
                let opened = await opening.value
                XCTAssertFalse(opened)
                XCTAssertTrue(model.isSending)
                XCTAssertEqual(model.conversationId, notificationPrimaryID)
                XCTAssertTrue(model.messages.contains(where: { $0.id.hasPrefix("stream-") }))
                XCTAssertTrue(model.messages.contains(where: { $0.role == .user && $0.text == "Keep this reply in the original conversation" }))
                XCTAssertNil(model.errorMessage, "An older success or failure cannot interrupt the new reply")
                model.cancelSend()
                let cancellationDeadline = ContinuousClock.now + .seconds(2)
                while model.hasUnresolvedTurn, ContinuousClock.now < cancellationDeadline {
                    try await Task.sleep(for: .milliseconds(10))
                }
                XCTAssertFalse(model.hasUnresolvedTurn, "The fixture's terminal cancellation receipt settles the turn before cleanup")
                XCTAssertFalse(model.isSending)
                if let readyStream {
                    StubURLProtocol.cancelStream(operationId: readyStream.operationID,
                                                 authorization: readyStream.authorization)
                }
                let didDrain = await cancelAndDrain(session, invalidate: false)
                XCTAssertTrue(didDrain, "The iteration's URLSession must drain before the next prime")
                StubURLProtocol.endTestCase(iterationID)
            }
        }
    }

    @MainActor
    func testSlowConversationCreationCannotReplaceNewerNavigationOrItsError() async throws {
        for newerAction in ["conversation", "page"] {
            for status in [200, 500] {
                let model = try await notificationModel()
                let body = status == 200
                    ? Data("{\"conversationId\":\"\(notificationOtherID)\"}".utf8)
                    : Data(#"{"error":"Create failed"}"#.utf8)
                StubURLProtocol.prime([
                    .delayed(after: 0.05, status: status, body: body),
                    .success(status: 200, body: try JSONEncoder().encode(notificationConversation(notificationSideID))),
                ])
                let creating = Task { await model.createConversation() }
                while StubURLProtocol.attempts.isEmpty { await Task.yield() }
                if newerAction == "conversation" {
                    let opened = await model.openConversation(id: notificationSideID)
                    XCTAssertTrue(opened)
                } else { model.present(.settings) }
                let created = await creating.value
                XCTAssertFalse(created)
                XCTAssertEqual(model.conversationId, newerAction == "conversation" ? notificationSideID : notificationPrimaryID)
                XCTAssertEqual(model.presentedRoute, newerAction == "page" ? .settings : nil)
                XCTAssertNil(model.errorMessage)
                XCTAssertEqual(StubURLProtocol.attempts, newerAction == "conversation" ? ["POST", "GET"] : ["POST"])
            }
        }
    }

    @MainActor
    func testLateConversationMutationsCannotPublishIntoAReplacementOwner() async throws {
        for action in ["hide", "create", "model"] {
            let model = try await notificationModel()
            let original = try XCTUnwrap(model.messages.first)
            let oldBody = action == "create"
                ? Data("{\"conversationId\":\"\(notificationOtherID)\"}".utf8)
                : Data(#"{"ok":true}"#.utf8)
            let replacement = BootstrapResponse(generatedAt: "2026-10-03T00:00:01Z",
                identity: .init(id: "replacement-owner", name: "Robin", avatarUrl: nil),
                shell: try JSONDecoder().decode(BootstrapResponse.self, from: notificationBootstrap()).shell,
                conversation: notificationConversation(notificationPrimaryID))
            let mutationPath: String
            switch action {
            case "hide": mutationPath = "/api/mobile/v1/chats/\(notificationPrimaryID)/messages/\(original.id)"
            case "create": mutationPath = "/api/mobile/v1/chats"
            default: mutationPath = "/api/mobile/v1/chats/\(notificationPrimaryID)"
            }
            StubURLProtocol.primeBootstrap(try JSONEncoder().encode(replacement),
                overview: [.success(status: 401, body: Data()), .success(status: 401, body: Data())],
                queued: [.held(status: 200, body: oldBody)])
            defer { StubURLProtocol.releaseHeldResponse(path: mutationPath) }
            let mutation = Task {
                switch action {
                case "hide": await model.hideMessage(original)
                case "create": _ = await model.createConversation()
                default: _ = await model.changeConversationModel("candidate-model")
                }
            }
            let heldDeadline = ContinuousClock.now.advanced(by: .seconds(5))
            while !StubURLProtocol.isHoldingResponse(path: mutationPath), ContinuousClock.now < heldDeadline {
                await Task.yield()
            }
            XCTAssertTrue(StubURLProtocol.isHoldingResponse(path: mutationPath),
                "The old-owner mutation stays pending until replacement bootstrap is applied")
            await model.refreshAll(reportFailure: false)
            XCTAssertEqual(model.bootstrap?.identity.id, "replacement-owner")
            XCTAssertEqual(model.conversationId, notificationPrimaryID)
            StubURLProtocol.releaseHeldResponse(path: mutationPath)
            await mutation.value
            XCTAssertEqual(model.bootstrap?.identity.id, "replacement-owner")
            XCTAssertEqual(model.conversationId, notificationPrimaryID)
            XCTAssertNil(model.hiddenMessageUndo)
            XCTAssertNil(model.errorMessage)
            XCTAssertEqual(StubURLProtocol.attempts.filter { $0 == "POST" }.count, 1)
            let reads = StubURLProtocol.urls.filter { $0.path == "/api/mobile/v1/bootstrap" || $0.path == "/api/mobile/v1/overview" }
            XCTAssertEqual(reads.filter { $0.path == "/api/mobile/v1/bootstrap" }.count, 1)
            XCTAssertTrue((1...2).contains(reads.filter { $0.path == "/api/mobile/v1/overview" }.count))
            XCTAssertEqual(StubURLProtocol.attempts.count, reads.count + 1,
                "The old result cannot issue a conversation read; a replaced owner needs a fresh overview")
            XCTAssertFalse(StubURLProtocol.requests.contains(where: {
                $0.0 == "GET" && $0.1.path.hasPrefix("/api/mobile/v1/chats/")
            }), "A stale create/model result cannot load or publish a conversation for the replacement owner")
        }
    }

    @MainActor
    func testReplacementBootstrapResetsPrivateDraftsCachesAndRejectsOlderProjections() async throws {
        let model = try await notificationModel()
        let oldScope = try XCTUnwrap(model.composerDraftScope)
        model.saveComposerDraft("Private unsent text for the old owner", in: oldScope)
        let oldOverview = try overviewBody(pending: [pendingApproval(id: "old-owner-approval")])
        StubURLProtocol.prime([
            .success(status: 200, body: oldOverview),
            .success(status: 200, body: try JSONEncoder().encode(ActivityList(items: [], archivedCount: 1))),
        ])
        await model.refreshOverview(reportFailure: false)
        await model.refreshArchivedActivity(reportFailure: false)
        XCTAssertNotNil(model.overview)
        XCTAssertNotNil(model.archivedActivity)
        let replacement = BootstrapResponse(generatedAt: "2026-10-03T00:00:01Z",
            identity: .init(id: "replacement-owner", name: "Robin", avatarUrl: nil),
            shell: try JSONDecoder().decode(BootstrapResponse.self, from: notificationBootstrap()).shell,
            conversation: notificationConversation(notificationPrimaryID))
        StubURLProtocol.primeBootstrap(try JSONEncoder().encode(replacement), overview: [
            .delayed(after: 0.05, status: 200, body: oldOverview),
            .success(status: 401, body: Data()),
            .success(status: 401, body: Data()),
        ])
        let oldProjection = Task { await model.refreshOverview(reportFailure: false) }
        while StubURLProtocol.attempts.isEmpty { await Task.yield() }
        await model.refreshAll(reportFailure: false)
        await oldProjection.value
        let newScope = try XCTUnwrap(model.composerDraftScope)
        XCTAssertEqual(model.bootstrap?.identity.id, "replacement-owner")
        XCTAssertEqual(newScope.session, oldScope.session + 1, "Owner replacement creates a new draft session even with the same URL/key/conversation")
        XCTAssertEqual(newScope.conversationID, oldScope.conversationID)
        XCTAssertEqual(model.composerDraft(in: oldScope), "")
        XCTAssertEqual(model.composerDraft(in: newScope), "")
        model.saveComposerDraft("Late disappearing view text", in: oldScope)
        XCTAssertEqual(model.composerDraft(in: newScope), "", "The previous view cannot save into the replacement owner")
        XCTAssertNil(model.overview, "The old projection must be cleared and its late response fenced out")
        XCTAssertNil(model.archivedActivity)
        XCTAssertEqual(model.pendingApprovalCount, 0)
        XCTAssertNil(model.errorMessage)
        StubURLProtocol.primeBootstrap(try JSONEncoder().encode(replacement))
        await model.refreshAll(reportFailure: false)
        XCTAssertEqual(model.composerDraftScope?.session, newScope.session, "The same replacement identity must not reset twice")
    }

    @MainActor
    private func checkForegroundWhileOverviewIsHeld(cold: Bool) async throws {
        let suite = "assistant.foreground-order.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        defaults.set(true, forKey: "assistant.connection-configured")
        defaults.set(true, forKey: "assistant.push-prompted")
        let model = AppModel(apiClient: makeClient(), defaults: defaults, storeConnectionToken: { _ in },
                             systemSurfaces: RecordingAppSystemSurfaces())
        defer { model.scenePhaseDidChange(.background) }
        let overview = "/api/mobile/v1/overview"
        let foreground = "/api/mobile/v1/activity/foreground"
        let heldOverview = expectation(description: "Dashboard has not returned")
        let heldReport = expectation(description: "Authenticated foreground reached the server")
        StubURLProtocol.prime([], paths: [
            "/api/mobile/v1/bootstrap": [.success(status: 200, body: try notificationBootstrap())],
            overview: [.held(status: 401, body: Data(), didHold: heldOverview)],
            foreground: [.held(status: 503, body: Data(), didHold: heldReport)],
        ])
        defer {
            for path in [overview, foreground] {
                StubURLProtocol.retireHeldResponse(path: path, testCaseID: testCaseID)
            }
        }
        let refresh = Task {
            if cold { await model.connect() }
            else { await model.refreshAll(reportFailure: false, foreground: true) }
        }
        await fulfillment(of: [heldOverview, heldReport], timeout: 5)
        XCTAssertNotNil(model.bootstrap)
        XCTAssertTrue(StubURLProtocol.isHoldingResponse(path: overview))
        StubURLProtocol.releaseHeldResponse(path: foreground)
        StubURLProtocol.releaseHeldResponse(path: overview)
        await refresh.value
        XCTAssertEqual(StubURLProtocol.urls.filter { $0.path == foreground }.count, 1,
                       "Finishing setup cannot retry a failed POST from the same activation")
    }

    @MainActor
    func testReturningForegroundReportsWhileDashboardIsHeld() async throws {
        try await checkForegroundWhileOverviewIsHeld(cold: false)
    }

    @MainActor
    func testColdForegroundReportsWhileDashboardIsHeld() async throws {
        try await checkForegroundWhileOverviewIsHeld(cold: true)
    }

    @MainActor
    func testForegroundRequiresCurrentActiveAuthenticatedSetup() async throws {
        let suite = "assistant.foreground-gates.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let foreground = "/api/mobile/v1/activity/foreground"
        let client = makeClient()
        let unpaired = AppModel(apiClient: client, defaults: defaults, storeConnectionToken: { _ in },
                                 systemSurfaces: RecordingAppSystemSurfaces())
        StubURLProtocol.primeBootstrap(try notificationBootstrap())
        await unpaired.refreshAll(reportFailure: false, foreground: true)
        XCTAssertFalse(StubURLProtocol.urls.contains { $0.path == foreground }, "Do not bypass onboarding")
        unpaired.scenePhaseDidChange(.background)

        defaults.set(true, forKey: "assistant.connection-configured")
        defaults.set(true, forKey: "assistant.push-prompted")
        let model = AppModel(apiClient: client, defaults: defaults, storeConnectionToken: { _ in },
                             systemSurfaces: RecordingAppSystemSurfaces())
        StubURLProtocol.primeBootstrap(try notificationBootstrap())
        await model.refreshAll(reportFailure: false)
        XCTAssertFalse(StubURLProtocol.urls.contains { $0.path == foreground }, "Manual refresh is not an open")
        let bootstrap = "/api/mobile/v1/bootstrap"
        StubURLProtocol.prime([], paths: [
            bootstrap: [.success(status: 401, body: Data())],
            "/api/mobile/v1/overview": [.success(status: 401, body: Data())],
        ])
        await model.refreshAll(reportFailure: false, foreground: true)
        XCTAssertFalse(StubURLProtocol.urls.contains { $0.path == foreground }, "Cached identity cannot authorize a failed bootstrap")
        let held = expectation(description: "Suspended foreground authentication")
        StubURLProtocol.prime([], paths: [
            bootstrap: [.held(status: 200, body: try notificationBootstrap(), didHold: held)],
            "/api/mobile/v1/overview": [.success(status: 401, body: Data())],
        ])
        defer { StubURLProtocol.retireHeldResponse(path: bootstrap, testCaseID: testCaseID) }
        let request = Task { await model.refreshAll(reportFailure: false, foreground: true) }
        await fulfillment(of: [held], timeout: 5)
        model.scenePhaseDidChange(.background)
        StubURLProtocol.releaseHeldResponse(path: bootstrap)
        await request.value
        XCTAssertFalse(StubURLProtocol.urls.contains { $0.path == foreground }, "A delayed bootstrap cannot report from the background")
    }

    @MainActor
    func testFirstEligibleForegroundCrossesOwnerWakeBoundaryOnce() async throws {
        let model = try await notificationModel(ownerTimeZone: "America/Los_Angeles")
        let path = "/api/mobile/v1/activity/foreground"
        let before = try XCTUnwrap(ISO8601DateFormatter().date(from: "2026-09-23T10:55:00Z"))
        StubURLProtocol.prime([], paths: [
            path: [
                .success(status: 200, body: Data(#"{"ok":true,"wakeBriefFired":false}"#.utf8)),
                .success(status: 200, body: Data(#"{"ok":true,"wakeBriefFired":true}"#.utf8)),
                .success(status: 200, body: Data(#"{"ok":true,"wakeBriefFired":false}"#.utf8)),
            ],
        ])
        await model.reportForegroundActivity(at: before)
        await model.reportForegroundActivity(at: before.addingTimeInterval(299))
        XCTAssertEqual(StubURLProtocol.attempts, ["POST"], "03:59:59 is still before the owner's wake window")
        await model.reportForegroundActivity(at: before.addingTimeInterval(300))
        XCTAssertEqual(StubURLProtocol.attempts, ["POST", "POST"], "The 04:00 open must reach the server")
        await model.reportForegroundActivity(at: before.addingTimeInterval(2099))
        XCTAssertEqual(StubURLProtocol.attempts.count, 2, "The second report starts a fresh throttle window")
        await model.reportForegroundActivity(at: before.addingTimeInterval(2100))
        XCTAssertEqual(StubURLProtocol.urls.map(\.path), [path, path, path])
    }

    @MainActor
    func testPendingPreWakeFailureCannotClearFirstEligibleForeground() async throws {
        let model = try await notificationModel(ownerTimeZone: "America/Los_Angeles")
        let path = "/api/mobile/v1/activity/foreground"
        let before = try XCTUnwrap(ISO8601DateFormatter().date(from: "2026-12-01T11:55:00Z"))
        let held = expectation(description: "Pre-wake report is pending")
        StubURLProtocol.prime([], paths: [
            path: [
                .held(status: 503, body: Data(), didHold: held),
                .success(status: 200, body: Data(#"{"ok":true,"wakeBriefFired":true}"#.utf8)),
            ],
        ])
        defer { StubURLProtocol.retireHeldResponse(path: path, testCaseID: testCaseID) }
        let previous = Task { await model.reportForegroundActivity(at: before) }
        await fulfillment(of: [held], timeout: 5)
        await model.reportForegroundActivity(at: before.addingTimeInterval(600))
        XCTAssertEqual(StubURLProtocol.attempts, ["POST", "POST"], "04:05 is a new foreground opportunity")
        StubURLProtocol.releaseHeldResponse(path: path)
        await previous.value
        await model.reportForegroundActivity(at: before.addingTimeInterval(660))
        XCTAssertEqual(StubURLProtocol.urls.map(\.path), [path, path])
    }

    @MainActor
    func testForegroundReportRecoversOnNextOpenAndThrottlesSuccess() async throws {
        let model = try await notificationModel()
        let path = "/api/mobile/v1/activity/foreground"
        StubURLProtocol.prime([], paths: [
            path: [
                .failure(URLError(.notConnectedToInternet)),
                .success(status: 200, body: Data(#"{"ok":true,"wakeBriefFired":true}"#.utf8)),
            ],
        ])

        await model.reportForegroundActivity()
        XCTAssertEqual(StubURLProtocol.attempts, ["POST"], "Failure must not automatically replay the POST")
        await model.reportForegroundActivity()
        XCTAssertEqual(StubURLProtocol.attempts, ["POST", "POST"], "The next foreground can recover")
        await model.reportForegroundActivity()
        XCTAssertEqual(StubURLProtocol.urls.map(\.path), [path, path], "A successful report suppresses rapid repeats")
    }

    @MainActor
    func testLateForegroundFailureCannotClearReplacementOwnerThrottle() async throws {
        let model = try await notificationModel()
        let path = "/api/mobile/v1/activity/foreground"
        let held = expectation(description: "Original owner foreground POST is pending")
        StubURLProtocol.prime([], paths: [
            path: [
                .held(status: 503, body: Data(), didHold: held),
                .success(status: 200, body: Data(#"{"ok":true,"wakeBriefFired":false}"#.utf8)),
            ],
            "/api/mobile/v1/bootstrap": [
                .success(status: 200, body: try notificationBootstrap(owner: "replacement-owner")),
            ],
            "/api/mobile/v1/overview": [
                .success(status: 401, body: Data()), .success(status: 401, body: Data()),
            ],
        ])
        defer { StubURLProtocol.retireHeldResponse(path: path, testCaseID: testCaseID) }
        let original = Task { await model.reportForegroundActivity() }
        await fulfillment(of: [held], timeout: 5)
        await model.reportForegroundActivity()
        XCTAssertEqual(StubURLProtocol.attempts, ["POST"], "Coalesce concurrent foreground events")

        await model.refreshAll(reportFailure: false)
        XCTAssertEqual(model.bootstrap?.identity.id, "replacement-owner")
        await model.reportForegroundActivity()
        XCTAssertEqual(StubURLProtocol.urls.filter { $0.path == path }.count, 2,
                       "A pending report cannot suppress a different owner's first foreground")
        StubURLProtocol.releaseHeldResponse(path: path)
        await original.value
        await model.reportForegroundActivity()
        XCTAssertEqual(StubURLProtocol.urls.filter { $0.path == path }.count, 2,
                       "The late failure cannot undo the replacement owner's successful report")
    }

    @MainActor
    func testReplacementBootstrapDiscardsItsSpeculativeOverviewAndReadsTheNewOwner() async throws {
        let model = try await notificationModel()
        let oldScope = try XCTUnwrap(model.composerDraftScope)
        let replacement = BootstrapResponse(generatedAt: "2026-10-03T00:00:01Z",
            identity: .init(id: "replacement-owner", name: "Robin", avatarUrl: nil),
            shell: try JSONDecoder().decode(BootstrapResponse.self, from: notificationBootstrap()).shell,
            conversation: notificationConversation(notificationPrimaryID))
        StubURLProtocol.prime([], paths: [
            "/api/mobile/v1/bootstrap": [.delayed(after: 0.04, status: 200, body: try JSONEncoder().encode(replacement))],
            "/api/mobile/v1/overview": [
                .success(status: 200, body: try overviewBody(pending: [pendingApproval(id: "old-owner-approval")])),
                .success(status: 200, body: try overviewBody(pending: [pendingApproval(id: "replacement-owner-approval")])),
            ],
        ])
        await model.refreshAll(reportFailure: false)
        XCTAssertEqual(model.bootstrap?.identity.id, "replacement-owner")
        XCTAssertEqual(model.composerDraftScope?.session, oldScope.session + 1)
        XCTAssertEqual(model.overview?.approvals.pending.map(\.approval.id), ["replacement-owner-approval"],
            "Updating the bootstrap ticket cannot bless a projection requested for the previous owner")
        let paths = StubURLProtocol.urls.map(\.path)
        XCTAssertEqual(Set(paths.prefix(2)), ["/api/mobile/v1/bootstrap", "/api/mobile/v1/overview"])
        XCTAssertEqual(paths.filter { $0 == "/api/mobile/v1/overview" }.count, 2,
            "Only owner replacement needs another read; ordinary startup remains parallel")
    }

    @MainActor
    func testObservationTracksPrivateDraftScopeAndSeparatesUnrelatedScreenState() async throws {
        let model = try await notificationModel()
        let scope = try XCTUnwrap(model.composerDraftScope)
        let draftChanged = NativeObservationSignal()
        let messagesChanged = NativeObservationSignal()
        withObservationTracking { _ = model.composerDraftScope } onChange: { draftChanged.mark() }
        withObservationTracking { _ = model.messages } onChange: { messagesChanged.mark() }
        model.saveComposerDraft("Unsent words", in: scope)
        XCTAssertTrue(draftChanged.changed, "A private stored property can still supply a visible computed scope")
        XCTAssertFalse(messagesChanged.changed, "Saving a draft must not invalidate an unchanged transcript")
        let errorChanged = NativeObservationSignal()
        withObservationTracking { _ = model.errorMessage } onChange: { errorChanged.mark() }
        model.reportError(APIError.transport(URLError(.notConnectedToInternet)))
        XCTAssertTrue(errorChanged.changed)
        XCTAssertFalse(messagesChanged.changed, "An unrelated error is observed separately from message contents")
        XCTAssertEqual(model.composerDraft(in: scope), "Unsent words")
    }
}

private final class NativeObservationSignal: @unchecked Sendable {
    private let lock = NSLock()
    private var value = false
    var changed: Bool { lock.withLock { value } }
    func mark() { lock.withLock { value = true } }
}

extension APIClientRetryTests {
    @MainActor
    func testCancelledCardRefreshKeepsTheOriginalReceiptAndConnection() async {
        let model = AppModel(apiClient: makeClient(), initialMessages: [
            ChatMessage(id: "card-message", role: .assistant, parts: [RichMessageFixture.generated()])
        ])
        StubURLProtocol.prime([.stream(body: Data())])
        let request = Task { await model.refreshSavedCard(id: "saved-1") }
        while StubURLProtocol.attempts.isEmpty { await Task.yield() }
        request.cancel()
        let failure = await request.value
        XCTAssertEqual(failure, "The refresh could not be confirmed. Try again.")
        XCTAssertFalse(model.messages[0].hasRefreshingCard, "A cancelled request cannot publish an optimistic refresh receipt")
        XCTAssertEqual(StubURLProtocol.attempts, ["POST"])
    }

    @MainActor
    func testSuggestionReceiptCannotCrossAnAuthenticatedOwnerReplacement() async throws {
        let model = try await notificationModel()
        let oldConversation = ConversationView(conversation: .init(id: notificationPrimaryID,
            title: "Original owner", modelOverride: nil, archivedAt: nil, isPrimary: true),
            agentName: "Ada", agentTimezone: "UTC", messages: [suggestionMessage()], models: [],
            goalTitle: nil, canArchive: false, cursor: nil, asyncTurn: nil)
        StubURLProtocol.prime([.success(status: 200, body: try JSONEncoder().encode(oldConversation))])
        let opened = await model.openConversation(id: notificationPrimaryID)
        XCTAssertTrue(opened)
        StubURLProtocol.prime([.delayed(after: 0.2, status: 200,
            body: Data(#"{"ok":true,"decision":"accepted","taskId":"old-owner-task"}"#.utf8))])
        let request = Task { await model.decideSuggestion(id: "s1", decision: .accepted) }
        while StubURLProtocol.attempts.isEmpty { await Task.yield() }
        var replacement = try XCTUnwrap(JSONSerialization.jsonObject(with: notificationBootstrap()) as? [String: Any])
        replacement["identity"] = ["id": "replacement-owner", "name": "New assistant"]
        StubURLProtocol.primeBootstrap(try JSONSerialization.data(withJSONObject: replacement),
            overview: [.success(status: 401, body: Data()), .success(status: 401, body: Data())])
        await model.refreshAll()
        let failure = await request.value
        XCTAssertEqual(model.bootstrap?.identity.id, "replacement-owner")
        XCTAssertEqual(failure, "Your connection changed. Check this suggestion on its original assistant.")
        XCTAssertTrue(model.messages.flatMap(\.suggestionParts).isEmpty,
            "An old assistant's receipt cannot enter the replacement owner's transcript")
    }

    func testChecklistCorrectionProjectionUsesExactBoundedQuery() async throws {
        let taskID = "123e4567-e89b-12d3-a456-426614174000"
        let itemID = "lookup-1"
        StubURLProtocol.prime([.success(status: 200, body: Data(
            #"{"id":"123e4567-e89b-12d3-a456-426614174000","eligible":true,"revision":0,"items":[{"id":"lookup-1","label":"Find my flight from Berlin"}]}"#.utf8
        ))])

        let projection = try await makeClient().checklistCorrectionProjection(taskID: taskID)

        XCTAssertTrue(projection.isValid(for: taskID))
        XCTAssertEqual(projection.items, [.init(id: itemID, label: "Find my flight from Berlin")])
        XCTAssertEqual(StubURLProtocol.attempts, ["GET"])
        let url = try XCTUnwrap(StubURLProtocol.urls.first)
        XCTAssertEqual(url.path, "/api/mobile/v1/activity/\(taskID)")
        XCTAssertEqual(URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems, [
            URLQueryItem(name: "checklistCorrection", value: "1")
        ])
    }

    func testChecklistCorrectionProjectionDoesNotRetryAfterTransportFailure() async {
        let taskID = "123e4567-e89b-12d3-a456-426614174000"
        let projection = #"{"id":"123e4567-e89b-12d3-a456-426614174000","eligible":true,"revision":0,"items":[{"id":"lookup-1","label":"Find my flight from Berlin"}]}"#
        StubURLProtocol.prime([
            .failure(URLError(.timedOut)),
            .success(status: 200, body: Data(projection.utf8)),
        ])

        do {
            _ = try await makeClient().checklistCorrectionProjection(taskID: taskID)
            XCTFail("A failed projection read must not retry through the generic Activity GET policy.")
        } catch {
            XCTAssertEqual(StubURLProtocol.attempts, ["GET"])
        }
    }

    func testChecklistCancellationUsesExactBoundPayloadAndAuditReconciliation() async throws {
        let taskID = "123e4567-e89b-12d3-a456-426614174000"
        let itemID = "reminder-1"
        let operationID = "123e4567-e89b-12d3-a456-426614174001"
        StubURLProtocol.prime([.success(status: 200, body: Data(
            #"{"ok":true,"outcome":"cancelled","transitioned":true,"queueGeneration":7,"ownerMessageId":"123e4567-e89b-12d3-a456-426614174001","taskId":"123e4567-e89b-12d3-a456-426614174000","itemId":"reminder-1","checklistRevision":4,"cancellationRevision":2}"#.utf8
        ))])

        let result = await makeClient().cancelChecklistItem(
            taskID: taskID,
            itemID: itemID,
            expectedRevision: 4,
            expectedCancellationRevision: 1,
            ownerMessageID: operationID,
            itemLabel: "Remind me to pack"
        )

        XCTAssertEqual(result, .confirmed)
        XCTAssertEqual(StubURLProtocol.attempts, ["POST"])
        let body = try XCTUnwrap(StubURLProtocol.bodies.first)
        let payload = try XCTUnwrap(JSONSerialization.jsonObject(with: body) as? [String: Any])
        XCTAssertEqual(payload["action"] as? String, "cancel-checklist")
        XCTAssertEqual(payload["itemId"] as? String, itemID)
        XCTAssertEqual(payload["expectedRevision"] as? Int, 4)
        XCTAssertEqual(payload["expectedCancellationRevision"] as? Int, 1)
        XCTAssertEqual(payload["ownerMessageId"] as? String, operationID)
        XCTAssertEqual(Set(payload.keys), ["action", "itemId", "expectedRevision", "expectedCancellationRevision", "ownerMessageId"])
    }

    func testChecklistCancellationConfirmsOnlyExactOwnerAuditAfterAmbiguousPost() async throws {
        let taskID = "123e4567-e89b-12d3-a456-426614174000"
        let itemID = "lookup-1"
        let operationID = "123e4567-e89b-12d3-a456-426614174001"
        StubURLProtocol.prime([
            .success(status: 200, body: Data(#"{"ok":true}"#.utf8)),
            .success(status: 200, body: Data(
                #"{"id":"123e4567-e89b-12d3-a456-426614174000","checklistRevision":4,"cancellationRevision":2,"audit":{"revision":2,"checklistRevision":4,"taskId":"123e4567-e89b-12d3-a456-426614174000","conversationId":"conversation-1","ownerTaskId":"123e4567-e89b-12d3-a456-426614174000","ownerMessageId":"123e4567-e89b-12d3-a456-426614174001","itemIds":["lookup-1"],"requestSpans":["Find my flight"]}}"#.utf8
            )),
        ])

        let confirmed = await makeClient().cancelChecklistItem(
            taskID: taskID,
            itemID: itemID,
            expectedRevision: 4,
            expectedCancellationRevision: 1,
            ownerMessageID: operationID,
            itemLabel: "Find my flight"
        )
        XCTAssertEqual(confirmed, .confirmed)
        XCTAssertEqual(StubURLProtocol.attempts, ["POST", "GET"])
        let readbackURL = try XCTUnwrap(StubURLProtocol.urls.last)
        XCTAssertEqual(URLComponents(url: readbackURL, resolvingAgainstBaseURL: false)?.queryItems, [
            URLQueryItem(name: "cancellationOwnerMessageId", value: operationID)
        ])

        let body = ChecklistCancellationBody(
            itemId: itemID,
            expectedRevision: 4,
            expectedCancellationRevision: 1,
            ownerMessageId: operationID
        )
        let wrongItemAudit = ChecklistCancellationReconciliation(
            id: taskID,
            checklistRevision: 4,
            cancellationRevision: 2,
            audit: .init(
                revision: 2,
                checklistRevision: 4,
                taskId: taskID,
                ownerTaskId: taskID,
                ownerMessageId: operationID,
                itemIds: ["hotel-lookup"],
                requestSpans: ["Find my flight"]
            )
        )
        XCTAssertFalse(wrongItemAudit.confirms(body, taskID: taskID, itemLabel: "Find my flight"))
        let laterRevisionAudit = ChecklistCancellationReconciliation(
            id: taskID,
            checklistRevision: 5,
            cancellationRevision: 2,
            audit: .init(
                revision: 2,
                checklistRevision: 4,
                taskId: taskID,
                ownerTaskId: taskID,
                ownerMessageId: operationID,
                itemIds: [itemID],
                requestSpans: ["Find my flight"]
            )
        )
        XCTAssertTrue(laterRevisionAudit.confirms(body, taskID: taskID, itemLabel: "Find my flight"),
            "An exact audit remains proof when later checklist edits advance the outer revisions.")
        let foreignOwnerAudit = ChecklistCancellationReconciliation(
            id: taskID,
            checklistRevision: 5,
            cancellationRevision: 3,
            audit: .init(
                revision: 2,
                checklistRevision: 4,
                taskId: taskID,
                ownerTaskId: "another-task",
                ownerMessageId: operationID,
                itemIds: [itemID],
                requestSpans: ["Find my flight"]
            )
        )
        XCTAssertFalse(foreignOwnerAudit.confirms(body, taskID: taskID, itemLabel: "Find my flight"))
        let mismatchedLabelAudit = ChecklistCancellationReconciliation(
            id: taskID,
            checklistRevision: 5,
            cancellationRevision: 3,
            audit: .init(
                revision: 2,
                checklistRevision: 4,
                taskId: taskID,
                ownerTaskId: taskID,
                ownerMessageId: operationID,
                itemIds: [itemID],
                requestSpans: ["Find my hotel"]
            )
        )
        XCTAssertFalse(mismatchedLabelAudit.confirms(body, taskID: taskID, itemLabel: "Find my flight"))
    }

    func testChecklistCorrectionAcceptsExactPostReceiptWithoutRetry() async {
        let taskID = "123e4567-e89b-12d3-a456-426614174000"
        let itemID = "lookup-1"
        let operationID = "123e4567-e89b-12d3-a456-426614174001"
        let label = "Find my flight from Berlin to Paris"
        StubURLProtocol.prime([.success(status: 200, body: Data(
            #"{"ok":true,"outcome":"corrected","transitioned":true,"queueGeneration":3,"ownerMessageId":"123e4567-e89b-12d3-a456-426614174001","taskId":"123e4567-e89b-12d3-a456-426614174000","itemId":"lookup-1","revision":1,"replacementLabel":"Find my flight from Berlin to Paris","replacementKind":"lookup"}"#.utf8
        ))])

        let result = await makeClient().correctChecklistItem(
            taskID: taskID,
            itemID: itemID,
            expectedRevision: 0,
            ownerMessageID: operationID,
            replacementLabel: label
        )

        XCTAssertEqual(result, .confirmed)
        XCTAssertEqual(StubURLProtocol.attempts, ["POST"])
        let body = try? XCTUnwrap(StubURLProtocol.bodies.first)
        let payload = body.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
        XCTAssertEqual(payload?["action"] as? String, "correct-checklist")
        XCTAssertEqual(payload?["itemId"] as? String, itemID)
        XCTAssertEqual(payload?["expectedRevision"] as? Int, 0)
        XCTAssertEqual(payload?["ownerMessageId"] as? String, operationID)
        XCTAssertEqual(payload?["replacementKind"] as? String, "lookup")
        XCTAssertEqual(payload?["replacementLabel"] as? String, label)
    }

    func testChecklistCorrectionUsesServerUtf16ItemIdentifierBound() async throws {
        let taskID = "123e4567-e89b-12d3-a456-426614174000"
        let operationID = "123e4567-e89b-12d3-a456-426614174001"
        let itemID = String(repeating: "😀", count: 64)
        let label = "Find my flight"
        let response: [String: Any] = [
            "ok": true,
            "outcome": "corrected",
            "transitioned": true,
            "queueGeneration": 1,
            "ownerMessageId": operationID,
            "taskId": taskID,
            "itemId": itemID,
            "revision": 1,
            "replacementLabel": label,
            "replacementKind": "lookup",
        ]
        StubURLProtocol.prime([.success(
            status: 200,
            body: try JSONSerialization.data(withJSONObject: response)
        )])

        let result = await makeClient().correctChecklistItem(
            taskID: taskID,
            itemID: itemID,
            expectedRevision: 0,
            ownerMessageID: operationID,
            replacementLabel: label
        )

        XCTAssertEqual(itemID.utf16.count, 128)
        XCTAssertGreaterThan(itemID.utf8.count, 128)
        XCTAssertEqual(result, .confirmed, "The native client must use the route's UTF-16 bound for IDs.")
        let body = try XCTUnwrap(StubURLProtocol.bodies.first)
        let payload = try XCTUnwrap(JSONSerialization.jsonObject(with: body) as? [String: Any])
        XCTAssertEqual(payload["itemId"] as? String, itemID)
    }

    func testChecklistCorrectionReconcilesAmbiguousPostExactlyOnceWithSameOperationID() async throws {
        let taskID = "123e4567-e89b-12d3-a456-426614174000"
        let itemID = "lookup-1"
        let operationID = "123e4567-e89b-12d3-a456-426614174001"
        let label = "Find my flight from Berlin to Paris"
        StubURLProtocol.prime([
            .failure(URLError(.timedOut)),
            .success(status: 200, body: Data(
                #"{"id":"123e4567-e89b-12d3-a456-426614174000","revision":1,"audit":{"revision":1,"ownerMessageId":"123e4567-e89b-12d3-a456-426614174001","itemId":"lookup-1","toLabel":"Find my flight from Berlin to Paris","toKind":"lookup"}}"#.utf8
            )),
        ])

        let result = await makeClient().correctChecklistItem(
            taskID: taskID,
            itemID: itemID,
            expectedRevision: 0,
            ownerMessageID: operationID,
            replacementLabel: label
        )

        XCTAssertEqual(result, .confirmed)
        XCTAssertEqual(StubURLProtocol.attempts, ["POST", "GET"])
        let getURL = try XCTUnwrap(StubURLProtocol.urls.last)
        XCTAssertEqual(getURL.path, "/api/mobile/v1/activity/\(taskID)")
        XCTAssertEqual(URLComponents(url: getURL, resolvingAgainstBaseURL: false)?.queryItems, [
            URLQueryItem(name: "correctionOwnerMessageId", value: operationID)
        ])
        let sent = try XCTUnwrap(StubURLProtocol.bodies.first)
        let sentJSON = try XCTUnwrap(JSONSerialization.jsonObject(with: sent) as? [String: Any])
        XCTAssertEqual(sentJSON["ownerMessageId"] as? String, operationID)
    }

    func testChecklistCorrectionUsesAuditReadbackAfterMalformedSuccessBody() async {
        let taskID = "123e4567-e89b-12d3-a456-426614174000"
        let operationID = "123e4567-e89b-12d3-a456-426614174001"
        StubURLProtocol.prime([
            .success(status: 200, body: Data(#"{"ok":true}"#.utf8)),
            .success(status: 200, body: Data(
                #"{"id":"123e4567-e89b-12d3-a456-426614174000","revision":1,"audit":{"revision":1,"ownerMessageId":"123e4567-e89b-12d3-a456-426614174001","itemId":"lookup-1","toLabel":"Find my flight from Berlin","toKind":"lookup"}}"#.utf8
            )),
        ])

        let result = await makeClient().correctChecklistItem(
            taskID: taskID,
            itemID: "lookup-1",
            expectedRevision: 0,
            ownerMessageID: operationID,
            replacementLabel: "Find my flight from Berlin"
        )

        XCTAssertEqual(result, .confirmed)
        XCTAssertEqual(StubURLProtocol.attempts, ["POST", "GET"])
    }

    func testChecklistCorrectionDoesNotConfirmUnsafeQueueGenerationOrInvalidRevision() async {
        let taskID = "123e4567-e89b-12d3-a456-426614174000"
        let operationID = "123e4567-e89b-12d3-a456-426614174001"
        StubURLProtocol.prime([
            .success(status: 200, body: Data(
                #"{"ok":true,"outcome":"corrected","transitioned":true,"queueGeneration":9007199254740992,"ownerMessageId":"123e4567-e89b-12d3-a456-426614174001","taskId":"123e4567-e89b-12d3-a456-426614174000","itemId":"lookup-1","revision":1,"replacementLabel":"Find my flight from Berlin","replacementKind":"lookup"}"#.utf8
            )),
            .success(status: 200, body: Data(
                #"{"id":"123e4567-e89b-12d3-a456-426614174000","revision":1,"audit":{"revision":1,"ownerMessageId":"123e4567-e89b-12d3-a456-426614174001","itemId":"lookup-1","toLabel":"Find my flight from Berlin","toKind":"lookup"}}"#.utf8
            )),
        ])

        let result = await makeClient().correctChecklistItem(
            taskID: taskID,
            itemID: "lookup-1",
            expectedRevision: 0,
            ownerMessageID: operationID,
            replacementLabel: "Find my flight from Berlin"
        )

        XCTAssertEqual(result, .confirmed, "The unsafe POST receipt must be reconciled against the exact audit.")
        XCTAssertEqual(StubURLProtocol.attempts, ["POST", "GET"])

        let invalidBody = ChecklistCorrectionBody(
            itemId: "lookup-1",
            expectedRevision: Int.max,
            ownerMessageId: operationID,
            replacementLabel: "Find my flight from Berlin"
        )
        let impossiblePost = ChecklistCorrectionPostResponse(
            ok: true,
            outcome: "corrected",
            transitioned: true,
            queueGeneration: 0,
            ownerMessageId: operationID,
            taskId: taskID,
            itemId: "lookup-1",
            revision: 1,
            replacementLabel: "Find my flight from Berlin",
            replacementKind: "lookup"
        )
        XCTAssertFalse(impossiblePost.confirms(invalidBody, taskID: taskID))
        let impossibleReadback = ChecklistCorrectionReconciliation(
            id: taskID,
            revision: 1,
            audit: .init(
                revision: 1,
                ownerMessageId: operationID,
                itemId: "lookup-1",
                toLabel: "Find my flight from Berlin",
                toKind: "lookup"
            )
        )
        XCTAssertFalse(impossibleReadback.confirms(invalidBody, taskID: taskID))
    }

    func testChecklistCorrectionRejectsStalePostWithoutReadbackAndUnmatchedAuditStaysUnknown() async {
        let taskID = "123e4567-e89b-12d3-a456-426614174000"
        let operationID = "123e4567-e89b-12d3-a456-426614174001"
        StubURLProtocol.prime([.success(status: 409, body: Data(#"{"error":"stale"}"#.utf8))])
        let rejected = await makeClient().correctChecklistItem(
            taskID: taskID,
            itemID: "lookup-1",
            expectedRevision: 0,
            ownerMessageID: operationID,
            replacementLabel: "Find my flight from Berlin"
        )
        XCTAssertEqual(rejected, .rejected)
        XCTAssertEqual(StubURLProtocol.attempts, ["POST"])

        StubURLProtocol.prime([
            .success(status: 200, body: Data(#"{"ok":true,"outcome":"corrected","transitioned":true,"queueGeneration":3,"ownerMessageId":"123e4567-e89b-12d3-a456-426614174002","taskId":"123e4567-e89b-12d3-a456-426614174000","itemId":"lookup-1","revision":1,"replacementLabel":"Find my flight from Berlin","replacementKind":"lookup"}"#.utf8)),
            .success(status: 200, body: Data(#"{"id":"123e4567-e89b-12d3-a456-426614174000","revision":2,"audit":{"revision":2,"ownerMessageId":"other-operation","itemId":"lookup-1","toLabel":"Find my flight from Berlin","toKind":"lookup"}}"#.utf8)),
        ])
        let uncertain = await makeClient().correctChecklistItem(
            taskID: taskID,
            itemID: "lookup-1",
            expectedRevision: 0,
            ownerMessageID: operationID,
            replacementLabel: "Find my flight from Berlin"
        )
        XCTAssertEqual(uncertain, .uncertain)
        XCTAssertEqual(StubURLProtocol.attempts, ["POST", "GET"])
    }

    func testChecklistCorrectionHeldPostAndReadbackShareOneDeadline() async throws {
        StubURLProtocol.prime([
            .held(status: 200, body: Data()),
            .held(status: 200, body: Data()),
        ])
        let observer = DeadlineSessionObserver()
        let context = makeClient(requestScopeID: testCaseID, delegate: observer)
        let postURL = URL(string: "https://assistant.test/api/mobile/v1/activity/123e4567-e89b-12d3-a456-426614174000")!
        let readbackURL = URL(string: postURL.absoluteString + "?correctionOwnerMessageId=123e4567-e89b-12d3-a456-426614174001")!
        let start = ContinuousClock.now
        let result = await context.client.correctChecklistItem(
            taskID: "123e4567-e89b-12d3-a456-426614174000",
            itemID: "lookup-1",
            expectedRevision: 0,
            ownerMessageID: "123e4567-e89b-12d3-a456-426614174001",
            replacementLabel: "Find my flight from Berlin",
            totalDeadline: .milliseconds(220),
            postDeadline: .milliseconds(100)
        )
        let elapsed = ContinuousClock.now - start
        XCTAssertEqual(result, .uncertain)
        XCTAssertLessThan(elapsed, .milliseconds(700))
        // Cancellation can finish the API operation before URLProtocol's
        // serial queue registers the already-cancelled GET. Observe that
        // transport event separately from the operation's deadline.
        // Finish naturally; cleanup cancellation must not satisfy this barrier.
        context.session.finishTasksAndInvalidate()
        let observationDeadline = ContinuousClock.now + .seconds(2)
        while (!observer.invalidated ||
               !StubURLProtocol.hasStoppedRequest(method: "POST", url: postURL, testCaseID: testCaseID) ||
               !StubURLProtocol.hasStoppedRequest(method: "GET", url: readbackURL, testCaseID: testCaseID)),
              ContinuousClock.now < observationDeadline {
            try await Task.sleep(for: .milliseconds(10))
        }
        XCTAssertTrue(StubURLProtocol.hasStoppedRequest(method: "POST", url: postURL, testCaseID: testCaseID))
        XCTAssertTrue(StubURLProtocol.hasStoppedRequest(method: "GET", url: readbackURL, testCaseID: testCaseID))
        XCTAssertTrue(observer.invalidated)
        XCTAssertEqual(observer.requests.map(\.httpMethod), ["POST", "GET"])
        XCTAssertEqual(observer.requests.compactMap(\.url), [postURL, readbackURL])
        XCTAssertEqual(StubURLProtocol.attempts, ["POST", "GET"])
    }

    func testChecklistCorrectionExhaustedTotalDeadlineDoesNotStartReadback() async throws {
        StubURLProtocol.prime([
            .held(status: 200, body: Data()),
            .held(status: 200, body: Data()),
        ])
        let observer = DeadlineSessionObserver()
        let context = makeClient(requestScopeID: testCaseID, delegate: observer)
        let postURL = URL(string: "https://assistant.test/api/mobile/v1/activity/123e4567-e89b-12d3-a456-426614174000")!
        let start = ContinuousClock.now
        let result = await context.client.correctChecklistItem(
            taskID: "123e4567-e89b-12d3-a456-426614174000",
            itemID: "lookup-1",
            expectedRevision: 0,
            ownerMessageID: "123e4567-e89b-12d3-a456-426614174001",
            replacementLabel: "Find my flight from Berlin",
            totalDeadline: .milliseconds(100),
            postDeadline: .seconds(1)
        )
        let elapsed = ContinuousClock.now - start
        XCTAssertEqual(result, .uncertain)
        XCTAssertLessThan(elapsed, .milliseconds(700))
        context.session.finishTasksAndInvalidate()
        let observationDeadline = ContinuousClock.now + .seconds(2)
        while (!observer.invalidated ||
               !StubURLProtocol.hasStoppedRequest(method: "POST", url: postURL, testCaseID: testCaseID)),
              ContinuousClock.now < observationDeadline {
            try await Task.sleep(for: .milliseconds(10))
        }
        XCTAssertTrue(StubURLProtocol.hasStoppedRequest(method: "POST", url: postURL, testCaseID: testCaseID))
        XCTAssertTrue(observer.invalidated)
        XCTAssertEqual(observer.requests.map(\.httpMethod), ["POST"])
        XCTAssertEqual(observer.requests.compactMap(\.url), [postURL])
        XCTAssertEqual(StubURLProtocol.attempts, ["POST"])
    }

    @MainActor
    func testChecklistCorrectionManualRetryKeepsExactOperationAndDoesNotRetryAutomatically() async throws {
        let taskID = "123e4567-e89b-12d3-a456-426614174000"
        let itemID = "lookup-1"
        let projection = #"{"id":"123e4567-e89b-12d3-a456-426614174000","eligible":true,"revision":0,"items":[{"id":"lookup-1","label":"Find my flight from Berlin"}]}"#
        let unmatchedAudit = #"{"id":"123e4567-e89b-12d3-a456-426614174000","revision":1,"audit":{"revision":1,"ownerMessageId":"other-operation","itemId":"lookup-1","toLabel":"Find my flight from Berlin to Paris","toKind":"lookup"}}"#
        // Return a gateway timeout for each ambiguous write. The transport
        // timeout and the shared deadline have separate tests. Here both
        // attempts must reach their operation-specific audit readback.
        StubURLProtocol.prime([
            .success(status: 200, body: Data(projection.utf8)),
            .success(status: 504, body: Data()),
            .success(status: 200, body: Data(unmatchedAudit.utf8)),
            .success(status: 504, body: Data()),
            .success(status: 200, body: Data(unmatchedAudit.utf8)),
        ])
        let controller = ChecklistCorrectionController(
            context: ChecklistCorrectionRequestContext(
                ownerID: "owner-a",
                connectionVersion: 4,
                client: makeClient()
            ),
            taskID: taskID,
            connectionIsCurrent: { true }
        )
        await controller.load()
        XCTAssertEqual(controller.loadState, .ready)
        controller.select(.init(id: itemID, label: "Find my flight from Berlin"))
        controller.updateDraft("Find my flight from Berlin to Paris")

        let first = await controller.submit()
        let operationID = try XCTUnwrap(controller.operationID)
        XCTAssertEqual(first, .uncertain)
        XCTAssertEqual(StubURLProtocol.attempts, ["GET", "POST", "GET"],
            "An unclear result must not trigger a second POST automatically.")

        let manualRetry = await controller.submit()
        XCTAssertEqual(manualRetry, .uncertain)
        XCTAssertEqual(controller.operationID, operationID)
        XCTAssertEqual(controller.draft, "Find my flight from Berlin to Paris")
        XCTAssertEqual(StubURLProtocol.attempts, ["GET", "POST", "GET", "POST", "GET"])

        let auditReads = StubURLProtocol.requests.filter { $0.0 == "GET" }.dropFirst()
        for read in auditReads {
            XCTAssertEqual(read.1.path, "/api/mobile/v1/activity/\(taskID)")
            XCTAssertEqual(URLComponents(url: read.1, resolvingAgainstBaseURL: false)?.queryItems, [
                URLQueryItem(name: "correctionOwnerMessageId", value: operationID)
            ])
        }

        let postBodies = StubURLProtocol.requests.filter { $0.0 == "POST" }.map { $0.3 }
        let retryOperationIDs = try postBodies.map { data -> String in
            let object = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
            return try XCTUnwrap(object["ownerMessageId"] as? String)
        }
        XCTAssertEqual(operationID, operationID.lowercased(), "The durable owner message id must match PostgreSQL UUID canonicalization.")
        XCTAssertEqual(retryOperationIDs, [operationID, operationID])
        let retryPayloads = try postBodies.map { data in
            try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        }
        XCTAssertEqual(retryPayloads[0] as NSDictionary, retryPayloads[1] as NSDictionary)

        StubURLProtocol.prime([.success(status: 200, body: Data(
            #"{"id":"123e4567-e89b-12d3-a456-426614174000","eligible":false,"revision":null,"items":[]}"#.utf8
        ))])
        await controller.load()
        XCTAssertTrue(StubURLProtocol.attempts.isEmpty, "An uncertain operation cannot be cleared by an unrelated projection refresh.")
        XCTAssertEqual(controller.selectedItemID, itemID)
        XCTAssertEqual(controller.operationID, operationID)
        XCTAssertEqual(controller.draft, "Find my flight from Berlin to Paris")
        controller.dispose()
    }

    @MainActor
    func testChecklistCancellationKeepsItemAndExactOperationUntilConfirmed() async throws {
        let taskID = "123e4567-e89b-12d3-a456-426614174000"
        let expectedOperationID = "123e4567-e89b-12d3-a456-426614174001"
        let projection = #"{"id":"123e4567-e89b-12d3-a456-426614174000","eligible":false,"revision":null,"items":[],"cancellationEligible":true,"cancellationChecklistRevision":4,"cancellationRevision":1,"cancellableItems":[{"id":"lookup-1","label":"Find my flight","status":"blocked"},{"id":"reminder-1","label":"Remind me to pack","status":"pending"}]}"#
        let unmatchedAudit = #"{"id":"123e4567-e89b-12d3-a456-426614174000","checklistRevision":4,"cancellationRevision":2,"audit":{"revision":2,"checklistRevision":4,"taskId":"123e4567-e89b-12d3-a456-426614174000","conversationId":"conversation-1","ownerTaskId":"123e4567-e89b-12d3-a456-426614174000","ownerMessageId":"other-operation","itemIds":["lookup-1"],"requestSpans":["Find my flight"]}}"#
        let exactReceipt = #"{"ok":true,"outcome":"cancelled","transitioned":true,"queueGeneration":8,"ownerMessageId":"123e4567-e89b-12d3-a456-426614174001","taskId":"123e4567-e89b-12d3-a456-426614174000","itemId":"lookup-1","checklistRevision":4,"cancellationRevision":2}"#
        StubURLProtocol.prime([
            .success(status: 200, body: Data(projection.utf8)),
            .success(status: 200, body: Data(#"{"ok":true}"#.utf8)),
            .success(status: 200, body: Data(unmatchedAudit.utf8)),
            .success(status: 200, body: Data(unmatchedAudit.utf8)),
            .success(status: 200, body: Data(exactReceipt.utf8)),
        ])
        let controller = ChecklistCorrectionController(
            context: ChecklistCorrectionRequestContext(
                ownerID: "owner-a",
                connectionVersion: 1,
                client: makeClient()
            ),
            taskID: taskID,
            connectionIsCurrent: { true },
            operationIDFactory: { expectedOperationID }
        )
        await controller.load()
        let selected = try XCTUnwrap(controller.cancellableItems.first(where: { $0.id == "lookup-1" }))
        XCTAssertEqual(controller.requestItems.map(\.id), ["lookup-1", "reminder-1"])
        XCTAssertEqual(Set(controller.requestItems.map(\.id)).count, controller.requestItems.count,
            "An editable lookup must not appear twice in the combined request list.")
        XCTAssertFalse(controller.requestItems.first(where: { $0.id == "lookup-1" })?.canChangeLookup == true,
            "A blocked lookup is cancellable but is not in the editable lookup projection.")
        XCTAssertTrue(controller.requestItems.first(where: { $0.id == "lookup-1" })?.canCancel == true)
        XCTAssertTrue(controller.requestItems.first(where: { $0.id == "reminder-1" })?.canCancel == true)
        controller.selectCancellationItem(selected)
        let selection = ChecklistCancellationSelection(
            itemID: selected.id,
            label: selected.label,
            checklistRevision: 4,
            cancellationRevision: 1
        )

        let firstResult = await controller.cancelSelectedItem(selection: selection)
        XCTAssertEqual(firstResult, .uncertain)
        let operationID = try XCTUnwrap(controller.cancellationOperationID)
        XCTAssertEqual(controller.selectedCancellationItem?.id, selected.id,
            "An unclear response must leave the selected item visible.")
        XCTAssertEqual(controller.cancellationTargetLabel, selected.label)
        await controller.load()
        XCTAssertEqual(StubURLProtocol.attempts, ["GET", "POST", "GET"],
            "A projection refresh must not clear or repeat an uncertain cancellation.")

        let statusResult = await controller.checkCancellationStatus()
        XCTAssertEqual(statusResult, .uncertain)
        XCTAssertEqual(StubURLProtocol.attempts, ["GET", "POST", "GET", "GET"])
        let statusURL = try XCTUnwrap(StubURLProtocol.urls.last)
        XCTAssertEqual(URLComponents(url: statusURL, resolvingAgainstBaseURL: false)?.queryItems, [
            URLQueryItem(name: "cancellationOwnerMessageId", value: operationID)
        ])

        let retryResult = await controller.cancelSelectedItem()
        XCTAssertEqual(retryResult, .confirmed)
        XCTAssertEqual(controller.cancellationOperationID, operationID)
        XCTAssertEqual(operationID, expectedOperationID)
        XCTAssertEqual(controller.selectedCancellationItem?.id, selected.id,
            "The item is not optimistically removed from the saved projection.")
        let cancellationPayloads = try StubURLProtocol.requests.filter { $0.0 == "POST" }.map { request in
            let data = try XCTUnwrap(request.3)
            return try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        }
        XCTAssertEqual(cancellationPayloads.count, 2)
        XCTAssertEqual(cancellationPayloads[0] as NSDictionary, cancellationPayloads[1] as NSDictionary,
            "A manual repeat must preserve the same operation ID and revision fences.")
        let expectedPayload: [String: Any] = [
            "action": "cancel-checklist",
            "itemId": selected.id,
            "expectedRevision": 4,
            "expectedCancellationRevision": 1,
            "ownerMessageId": expectedOperationID,
        ]
        XCTAssertEqual(cancellationPayloads[0] as NSDictionary, expectedPayload as NSDictionary)
        XCTAssertEqual(StubURLProtocol.attempts, ["GET", "POST", "GET", "GET", "POST"])
        controller.dispose()
    }

    @MainActor
    func testChecklistCancellationConfirmationCannotFollowChangedSelection() async throws {
        let taskID = "123e4567-e89b-12d3-a456-426614174000"
        let projection = #"{"id":"123e4567-e89b-12d3-a456-426614174000","eligible":false,"revision":null,"items":[],"cancellationEligible":true,"cancellationChecklistRevision":4,"cancellationRevision":1,"cancellableItems":[{"id":"lookup-1","label":"Find my flight","status":"pending"},{"id":"reminder-1","label":"Remind me to pack","status":"blocked"}]}"#
        StubURLProtocol.prime([.success(status: 200, body: Data(projection.utf8))])
        let controller = ChecklistCorrectionController(
            context: ChecklistCorrectionRequestContext(
                ownerID: "owner-a",
                connectionVersion: 1,
                client: makeClient()
            ),
            taskID: taskID,
            connectionIsCurrent: { true }
        )
        await controller.load()
        let first = try XCTUnwrap(controller.cancellableItems.first)
        controller.selectCancellationItem(first)
        let confirmation = ChecklistCancellationSelection(
            itemID: first.id,
            label: first.label,
            checklistRevision: 4,
            cancellationRevision: 1
        )
        let second = try XCTUnwrap(controller.cancellableItems.last)
        controller.selectCancellationItem(second)

        let staleSelectionResult = await controller.cancelSelectedItem(selection: confirmation)
        XCTAssertNil(staleSelectionResult)
        XCTAssertEqual(StubURLProtocol.attempts, ["GET"],
            "A confirmation for an old selection must never send a cancellation for the new item.")
        controller.dispose()
    }

    @MainActor
    func testCorrectionAndCancellationCannotPassEachOthersUncertainFence() async throws {
        let taskID = "123e4567-e89b-12d3-a456-426614174000"
        let projection = #"{"id":"123e4567-e89b-12d3-a456-426614174000","eligible":true,"revision":4,"items":[{"id":"lookup-1","label":"Find my flight"}],"cancellationEligible":true,"cancellationChecklistRevision":4,"cancellationRevision":1,"cancellableItems":[{"id":"lookup-1","label":"Find my flight","status":"pending"}]}"#
        let unknownCancellation = #"{"id":"123e4567-e89b-12d3-a456-426614174000","checklistRevision":4,"cancellationRevision":2,"audit":{"revision":2,"checklistRevision":4,"taskId":"123e4567-e89b-12d3-a456-426614174000","conversationId":"conversation-1","ownerTaskId":"123e4567-e89b-12d3-a456-426614174000","ownerMessageId":"other-operation","itemIds":["lookup-1"],"requestSpans":["Find my flight"]}}"#
        StubURLProtocol.prime([
            .success(status: 200, body: Data(projection.utf8)),
            .success(status: 200, body: Data(#"{"ok":true}"#.utf8)),
            .success(status: 200, body: Data(unknownCancellation.utf8)),
        ])
        let controller = ChecklistCorrectionController(
            context: ChecklistCorrectionRequestContext(
                ownerID: "owner-a",
                connectionVersion: 1,
                client: makeClient()
            ),
            taskID: taskID,
            connectionIsCurrent: { true }
        )
        await controller.load()
        controller.select(.init(id: "lookup-1", label: "Find my flight"))
        controller.updateDraft("Find my flight from Berlin")
        let cancellable = try XCTUnwrap(controller.cancellableItems.first)
        XCTAssertTrue(controller.selectCancellationItem(cancellable))
        let cancellationResult = await controller.cancelSelectedItem(selection: .init(
            itemID: cancellable.id,
            label: cancellable.label,
            checklistRevision: 4,
            cancellationRevision: 1
        ))
        XCTAssertEqual(cancellationResult, .uncertain)

        let correctionResult = await controller.submit()
        let correctionStatus = await controller.checkStatus()
        XCTAssertNil(correctionResult, "An uncertain cancellation must block a new correction POST.")
        XCTAssertNil(correctionStatus, "An uncertain cancellation must block correction status traffic too.")
        XCTAssertEqual(StubURLProtocol.attempts, ["GET", "POST", "GET"])
        controller.dispose()

        let unknownCorrection = #"{"id":"123e4567-e89b-12d3-a456-426614174000","revision":5,"audit":{"revision":5,"ownerMessageId":"other-operation","itemId":"lookup-1","toLabel":"Find my flight from Berlin","toKind":"lookup"}}"#
        StubURLProtocol.prime([
            .success(status: 200, body: Data(projection.utf8)),
            .success(status: 200, body: Data(#"{"ok":true}"#.utf8)),
            .success(status: 200, body: Data(unknownCorrection.utf8)),
        ])
        let reverse = ChecklistCorrectionController(
            context: ChecklistCorrectionRequestContext(
                ownerID: "owner-a",
                connectionVersion: 1,
                client: makeClient()
            ),
            taskID: taskID,
            connectionIsCurrent: { true }
        )
        await reverse.load()
        reverse.select(.init(id: "lookup-1", label: "Find my flight"))
        reverse.updateDraft("Find my flight from Berlin")
        let reverseCorrectionResult = await reverse.submit()
        XCTAssertEqual(reverseCorrectionResult, .uncertain)
        let blockedCancellation = try XCTUnwrap(reverse.cancellableItems.first)
        XCTAssertFalse(reverse.selectCancellationItem(blockedCancellation))
        let blockedCancellationResult = await reverse.cancelSelectedItem()
        XCTAssertNil(blockedCancellationResult)
        XCTAssertEqual(StubURLProtocol.attempts, ["GET", "POST", "GET"],
            "An uncertain correction cannot be overtaken by a cancellation POST.")
        reverse.dispose()
    }

    @MainActor
    func testConfirmedCorrectionStaysConfirmedWhenCancellationIsInterrupted() async throws {
        let taskID = "123e4567-e89b-12d3-a456-426614174000"
        let correctionID = "123e4567-e89b-12d3-a456-426614174001"
        let cancellationID = "123e4567-e89b-12d3-a456-426614174002"
        let firstProjection = #"{"id":"123e4567-e89b-12d3-a456-426614174000","eligible":true,"revision":0,"items":[{"id":"lookup-1","label":"Find my flight"}],"cancellationEligible":true,"cancellationChecklistRevision":0,"cancellationRevision":0,"cancellableItems":[{"id":"lookup-1","label":"Find my flight","status":"pending"},{"id":"reminder-1","label":"Remind me to pack","status":"pending"}]}"#
        let refreshedProjection = #"{"id":"123e4567-e89b-12d3-a456-426614174000","eligible":true,"revision":1,"items":[{"id":"lookup-1","label":"Find my flight from Berlin"}],"cancellationEligible":true,"cancellationChecklistRevision":1,"cancellationRevision":0,"cancellableItems":[{"id":"lookup-1","label":"Find my flight from Berlin","status":"pending"},{"id":"reminder-1","label":"Remind me to pack","status":"pending"}]}"#
        var generatedIDs = [correctionID, cancellationID]
        let controller = ChecklistCorrectionController(
            context: ChecklistCorrectionRequestContext(ownerID: "owner-a", connectionVersion: 1, client: makeClient()),
            taskID: taskID,
            connectionIsCurrent: { true },
            operationIDFactory: { generatedIDs.removeFirst() }
        )
        let path = "/api/mobile/v1/activity/\(taskID)"
        defer {
            controller.dispose()
            StubURLProtocol.releaseHeldResponse(path: path)
        }
        StubURLProtocol.prime([
            .success(status: 200, body: Data(firstProjection.utf8)),
            .success(status: 200, body: Data(#"{"ok":true,"outcome":"corrected","transitioned":true,"queueGeneration":2,"ownerMessageId":"123e4567-e89b-12d3-a456-426614174001","taskId":"123e4567-e89b-12d3-a456-426614174000","itemId":"lookup-1","revision":1,"replacementLabel":"Find my flight from Berlin","replacementKind":"lookup"}"#.utf8)),
            .success(status: 200, body: Data(refreshedProjection.utf8)),
            .held(status: 200, body: Data()),
        ])
        await controller.load()
        controller.select(.init(id: "lookup-1", label: "Find my flight"))
        controller.updateDraft("Find my flight from Berlin")
        let correctionResult = await controller.submit()
        XCTAssertEqual(correctionResult, .confirmed)
        await controller.load()
        XCTAssertEqual(controller.submission, .confirmed)

        let reminder = try XCTUnwrap(controller.cancellableItems.first(where: { $0.id == "reminder-1" }))
        XCTAssertTrue(controller.selectCancellationItem(reminder))
        let selection = ChecklistCancellationSelection(
            itemID: reminder.id,
            label: reminder.label,
            checklistRevision: 1,
            cancellationRevision: 0
        )
        let cancellation = Task { await controller.cancelSelectedItem(selection: selection) }
        let heldDeadline = ContinuousClock.now.advanced(by: .seconds(2))
        while !StubURLProtocol.isHoldingResponse(path: path), ContinuousClock.now < heldDeadline {
            try await Task.sleep(for: .milliseconds(10))
        }
        XCTAssertTrue(StubURLProtocol.isHoldingResponse(path: path))

        controller.cancelInFlight()
        _ = await cancellation.value
        XCTAssertEqual(controller.submission, .confirmed,
            "Interrupting a later cancellation must preserve the completed correction.")
        XCTAssertEqual(controller.cancellationSubmission, .uncertain)
        controller.cancelInFlight()
        XCTAssertEqual(controller.submission, .confirmed)
        XCTAssertEqual(controller.cancellationSubmission, .uncertain)
    }

    @MainActor
    func testConfirmedCancellationStaysConfirmedWhenCorrectionIsInterrupted() async throws {
        let taskID = "123e4567-e89b-12d3-a456-426614174000"
        let cancellationID = "123e4567-e89b-12d3-a456-426614174001"
        let correctionID = "123e4567-e89b-12d3-a456-426614174002"
        let projection = #"{"id":"123e4567-e89b-12d3-a456-426614174000","eligible":true,"revision":4,"items":[{"id":"lookup-1","label":"Find my flight"}],"cancellationEligible":true,"cancellationChecklistRevision":4,"cancellationRevision":1,"cancellableItems":[{"id":"lookup-1","label":"Find my flight","status":"pending"}]}"#
        var generatedIDs = [cancellationID, correctionID]
        let controller = ChecklistCorrectionController(
            context: ChecklistCorrectionRequestContext(ownerID: "owner-a", connectionVersion: 1, client: makeClient()),
            taskID: taskID,
            connectionIsCurrent: { true },
            operationIDFactory: { generatedIDs.removeFirst() }
        )
        let path = "/api/mobile/v1/activity/\(taskID)"
        defer {
            controller.dispose()
            StubURLProtocol.releaseHeldResponse(path: path)
        }
        StubURLProtocol.prime([
            .success(status: 200, body: Data(projection.utf8)),
            .success(status: 200, body: Data(#"{"ok":true,"outcome":"cancelled","transitioned":true,"queueGeneration":5,"ownerMessageId":"123e4567-e89b-12d3-a456-426614174001","taskId":"123e4567-e89b-12d3-a456-426614174000","itemId":"lookup-1","checklistRevision":4,"cancellationRevision":2}"#.utf8)),
            .held(status: 200, body: Data()),
        ])
        await controller.load()
        let lookup = try XCTUnwrap(controller.cancellableItems.first)
        XCTAssertTrue(controller.selectCancellationItem(lookup))
        let cancellationResult = await controller.cancelSelectedItem(selection: .init(
            itemID: lookup.id,
            label: lookup.label,
            checklistRevision: 4,
            cancellationRevision: 1
        ))
        XCTAssertEqual(cancellationResult, .confirmed)

        controller.selectLookupItem(id: lookup.id)
        controller.updateDraft("Find my flight from Berlin")
        let correction = Task { await controller.submit() }
        let heldDeadline = ContinuousClock.now.advanced(by: .seconds(2))
        while !StubURLProtocol.isHoldingResponse(path: path), ContinuousClock.now < heldDeadline {
            try await Task.sleep(for: .milliseconds(10))
        }
        XCTAssertTrue(StubURLProtocol.isHoldingResponse(path: path))

        controller.cancelInFlight()
        _ = await correction.value
        XCTAssertEqual(controller.cancellationSubmission, .confirmed,
            "Interrupting a later correction must preserve the completed cancellation.")
        XCTAssertEqual(controller.submission, .uncertain)
    }

    @MainActor
    func testInterruptedReloadPreservesBothConfirmedOperations() async throws {
        let taskID = "123e4567-e89b-12d3-a456-426614174000"
        let correctionID = "123e4567-e89b-12d3-a456-426614174001"
        let cancellationID = "123e4567-e89b-12d3-a456-426614174002"
        let firstProjection = #"{"id":"123e4567-e89b-12d3-a456-426614174000","eligible":true,"revision":0,"items":[{"id":"lookup-1","label":"Find my flight"}],"cancellationEligible":true,"cancellationChecklistRevision":0,"cancellationRevision":0,"cancellableItems":[{"id":"lookup-1","label":"Find my flight","status":"pending"},{"id":"reminder-1","label":"Remind me to pack","status":"pending"}]}"#
        let refreshedProjection = #"{"id":"123e4567-e89b-12d3-a456-426614174000","eligible":true,"revision":1,"items":[{"id":"lookup-1","label":"Find my flight from Berlin"}],"cancellationEligible":true,"cancellationChecklistRevision":1,"cancellationRevision":0,"cancellableItems":[{"id":"lookup-1","label":"Find my flight from Berlin","status":"pending"},{"id":"reminder-1","label":"Remind me to pack","status":"pending"}]}"#
        var generatedIDs = [correctionID, cancellationID]
        let controller = ChecklistCorrectionController(
            context: ChecklistCorrectionRequestContext(ownerID: "owner-a", connectionVersion: 1, client: makeClient()),
            taskID: taskID,
            connectionIsCurrent: { true },
            operationIDFactory: { generatedIDs.removeFirst() }
        )
        let path = "/api/mobile/v1/activity/\(taskID)"
        defer {
            controller.dispose()
            StubURLProtocol.releaseHeldResponse(path: path)
        }
        StubURLProtocol.prime([
            .success(status: 200, body: Data(firstProjection.utf8)),
            .success(status: 200, body: Data(#"{"ok":true,"outcome":"corrected","transitioned":true,"queueGeneration":2,"ownerMessageId":"123e4567-e89b-12d3-a456-426614174001","taskId":"123e4567-e89b-12d3-a456-426614174000","itemId":"lookup-1","revision":1,"replacementLabel":"Find my flight from Berlin","replacementKind":"lookup"}"#.utf8)),
            .success(status: 200, body: Data(refreshedProjection.utf8)),
            .success(status: 200, body: Data(#"{"ok":true,"outcome":"cancelled","transitioned":true,"queueGeneration":3,"ownerMessageId":"123e4567-e89b-12d3-a456-426614174002","taskId":"123e4567-e89b-12d3-a456-426614174000","itemId":"reminder-1","checklistRevision":1,"cancellationRevision":1}"#.utf8)),
            .held(status: 200, body: Data(refreshedProjection.utf8)),
        ])
        await controller.load()
        controller.select(.init(id: "lookup-1", label: "Find my flight"))
        controller.updateDraft("Find my flight from Berlin")
        let correctionResult = await controller.submit()
        XCTAssertEqual(correctionResult, .confirmed)
        await controller.load()
        let reminder = try XCTUnwrap(controller.cancellableItems.first(where: { $0.id == "reminder-1" }))
        XCTAssertTrue(controller.selectCancellationItem(reminder))
        let cancellationResult = await controller.cancelSelectedItem(selection: .init(
            itemID: reminder.id,
            label: reminder.label,
            checklistRevision: 1,
            cancellationRevision: 0
        ))
        XCTAssertEqual(cancellationResult, .confirmed)

        let reload = Task { await controller.load() }
        let heldDeadline = ContinuousClock.now.advanced(by: .seconds(2))
        while !StubURLProtocol.isHoldingResponse(path: path), ContinuousClock.now < heldDeadline {
            try await Task.sleep(for: .milliseconds(10))
        }
        XCTAssertTrue(StubURLProtocol.isHoldingResponse(path: path))

        controller.cancelInFlight()
        await reload.value
        XCTAssertEqual(controller.submission, .confirmed)
        XCTAssertEqual(controller.cancellationSubmission, .confirmed)
        XCTAssertEqual(controller.loadState, .unavailable)
    }

    @MainActor
    func testChecklistCorrectionOwnerTaskAndConnectionFencesPreventStalePublication() async throws {
        let taskID = "123e4567-e89b-12d3-a456-426614174000"
        let path = "/api/mobile/v1/activity/\(taskID)"
        let projection = #"{"id":"123e4567-e89b-12d3-a456-426614174000","eligible":true,"revision":0,"items":[{"id":"lookup-1","label":"Find my flight"}]}"#
        var activeOwner = "owner-a"
        var activeVersion = 4
        let context = ChecklistCorrectionRequestContext(
            ownerID: "owner-a",
            connectionVersion: 4,
            client: makeClient()
        )
        let isCurrent: @MainActor () -> Bool = {
            activeOwner == context.ownerID && activeVersion == context.connectionVersion
        }

        StubURLProtocol.prime([])
        activeOwner = "owner-b"
        let replacementOwnerController = ChecklistCorrectionController(
            context: context,
            taskID: taskID,
            connectionIsCurrent: isCurrent
        )
        await replacementOwnerController.load()
        XCTAssertTrue(StubURLProtocol.attempts.isEmpty, "A replaced owner cannot even read the saved correction projection.")
        replacementOwnerController.dispose()

        activeOwner = "owner-a"
        activeVersion += 1
        let replacementConnectionController = ChecklistCorrectionController(
            context: context,
            taskID: taskID,
            connectionIsCurrent: isCurrent
        )
        await replacementConnectionController.load()
        XCTAssertTrue(StubURLProtocol.attempts.isEmpty, "A new connection version cannot use an old API client.")
        replacementConnectionController.dispose()

        activeVersion = context.connectionVersion
        StubURLProtocol.prime([.held(status: 200, body: Data(projection.utf8))])
        let controller = ChecklistCorrectionController(
            context: context,
            taskID: taskID,
            connectionIsCurrent: isCurrent
        )
        defer {
            controller.dispose()
            StubURLProtocol.releaseHeldResponse(path: path)
        }
        let loading = Task { await controller.load() }
        let heldDeadline = ContinuousClock.now.advanced(by: .seconds(2))
        while !StubURLProtocol.isHoldingResponse(path: path), ContinuousClock.now < heldDeadline {
            try await Task.sleep(for: .milliseconds(10))
        }
        XCTAssertTrue(StubURLProtocol.isHoldingResponse(path: path), "The projection must be in flight before replacing its owner.")

        activeOwner = "owner-b"
        activeVersion += 1
        controller.dispose()
        StubURLProtocol.releaseHeldResponse(path: path)
        await loading.value

        XCTAssertNil(controller.projection)
        XCTAssertNil(controller.selectedItemID)
        XCTAssertEqual(controller.loadState, .loading)
        XCTAssertFalse(controller.isWorking)
        XCTAssertEqual(StubURLProtocol.attempts, ["GET"])

        StubURLProtocol.prime([.success(status: 200, body: Data(
            #"{"id":"123e4567-e89b-12d3-a456-426614174001","eligible":true,"revision":0,"items":[{"id":"lookup-1","label":"Find my flight"}]}"#.utf8
        ))])
        activeOwner = "owner-a"
        activeVersion = context.connectionVersion
        let wrongTaskController = ChecklistCorrectionController(
            context: context,
            taskID: taskID,
            connectionIsCurrent: isCurrent
        )
        await wrongTaskController.load()
        XCTAssertNil(wrongTaskController.projection)
        XCTAssertEqual(wrongTaskController.loadState, .unavailable,
            "A response for another task must not populate this task's selected item.")
        XCTAssertEqual(StubURLProtocol.attempts, ["GET"])
        wrongTaskController.dispose()
    }

    @MainActor
    func testChecklistCorrectionTaskEligibilityFencesPendingPostAndPreservesManualRetry() async throws {
        let taskID = "123e4567-e89b-12d3-a456-426614174000"
        let path = "/api/mobile/v1/activity/\(taskID)"
        let projection = #"{"id":"123e4567-e89b-12d3-a456-426614174000","eligible":true,"revision":0,"items":[{"id":"lookup-1","label":"Find my flight"}]}"#
        StubURLProtocol.prime([.success(status: 200, body: Data(projection.utf8))])
        let controller = ChecklistCorrectionController(
            context: ChecklistCorrectionRequestContext(
                ownerID: "owner-a",
                connectionVersion: 1,
                client: makeClient()
            ),
            taskID: taskID,
            connectionIsCurrent: { true }
        )
        await controller.load()
        controller.select(.init(id: "lookup-1", label: "Find my flight"))
        controller.updateDraft("Find my flight from Berlin")

        StubURLProtocol.prime([.held(status: 200, body: Data())])
        let pending = Task { await controller.submit() }
        let heldDeadline = ContinuousClock.now.advanced(by: .seconds(2))
        while !StubURLProtocol.isHoldingResponse(path: path), ContinuousClock.now < heldDeadline {
            try await Task.sleep(for: .milliseconds(10))
        }
        XCTAssertTrue(StubURLProtocol.isHoldingResponse(path: path), "The correction POST must be in flight before eligibility changes.")
        let operationID = try XCTUnwrap(controller.operationID)
        XCTAssertEqual(operationID, operationID.lowercased())

        controller.updateTaskEligibility(false)
        XCTAssertFalse(controller.canPublishResult)
        XCTAssertEqual(controller.submission, .uncertain)
        StubURLProtocol.releaseHeldResponse(path: path)
        let pendingResult = await pending.value
        XCTAssertEqual(pendingResult, .uncertain)
        XCTAssertEqual(StubURLProtocol.attempts, ["POST"], "An ineligible task cannot start reconciliation or another POST.")
        XCTAssertEqual(controller.operationID, operationID)
        XCTAssertEqual(controller.draft, "Find my flight from Berlin")

        let blockedRetry = await controller.submit()
        XCTAssertNil(blockedRetry, "A task that is no longer eligible must not send the saved attempt.")
        XCTAssertEqual(StubURLProtocol.attempts, ["POST"])

        controller.updateTaskEligibility(true)
        let receipt: [String: Any] = [
            "ok": true,
            "outcome": "already_applied",
            "transitioned": false,
            "queueGeneration": 2,
            "ownerMessageId": operationID,
            "taskId": taskID,
            "itemId": "lookup-1",
            "revision": 1,
            "replacementLabel": "Find my flight from Berlin",
            "replacementKind": "lookup",
        ]
        StubURLProtocol.prime([.success(
            status: 200,
            body: try JSONSerialization.data(withJSONObject: receipt)
        )])
        let confirmedRetry = await controller.submit()
        XCTAssertEqual(confirmedRetry, .confirmed)
        XCTAssertTrue(controller.canPublishResult)
        XCTAssertEqual(StubURLProtocol.attempts, ["POST"])
        let retry = try XCTUnwrap(StubURLProtocol.bodies.first)
        let payload = try XCTUnwrap(JSONSerialization.jsonObject(with: retry) as? [String: Any])
        XCTAssertEqual(payload["ownerMessageId"] as? String, operationID)
        controller.dispose()
    }
}

extension APIClientRetryTests {
    private func optimisticWorkspace(signature: String = "Original") -> Data {
        Data("""
        {"generatedAt":"2026-10-18T10:00:00Z","chats":{"current":[],"archived":[]},
        "memory":{"ownerName":"Owner","ownerContactId":"owner","health":{"totalUsable":0,"notYetOrganized":0,"awaitingReview":0,"ownerConfirmed":0},"facts":[],"awaitingReview":[],"peopleCount":0},
        "skills":[],"settings":{"agent":{"name":"Assistant","timezone":"UTC","locale":"en-US","signature":"\(signature)"},"schedules":[],"reminders":[],"policies":[],"goalAutomationCount":0},
        "costs":{"dailySpentUsd":0,"monthlySpentUsd":0,"heldUsd":0,"parkedTasks":0,"bySource":[],"byModel":[],"held":[],"topTasks":[],"recent":[]},"anomalies":[],"improvements":[]}
        """.utf8)
    }

    @MainActor
    func testSettingsSaveAcceptsUnder200msBeforeTheWriteResponds() async throws {
        StubURLProtocol.prime([.success(status: 200, body: optimisticWorkspace())])
        let model = AppModel(apiClient: makeClient())
        let loaded = await model.refreshWorkspace()
        XCTAssertTrue(loaded)
        StubURLProtocol.prime([
            .delayed(after: 0.5, status: 200, body: Data(#"{"ok":true}"#.utf8)),
            .success(status: 200, body: optimisticWorkspace(signature: "Changed"))
        ])
        let started = ContinuousClock.now
        let accepted = await model.updateAgentSettings(.init(timezone: "UTC", locale: "en-US", signature: "Changed"))
        XCTAssertTrue(accepted)
        XCTAssertLessThan(ContinuousClock.now - started, .milliseconds(200))
        XCTAssertEqual(model.workspace?.settings.agent.signature, "Changed")
        XCTAssertEqual(model.edits.pendingCount, 1)
        await model.edits.settle()
        XCTAssertEqual(StubURLProtocol.attempts, ["PATCH", "GET"])
        XCTAssertEqual(model.workspace?.settings.agent.signature, "Changed")
        XCTAssertTrue(model.edits.failures.isEmpty)
    }

    @MainActor
    func testRejectedSettingsSaveRollsBackAndKeepsDraftForRetry() async throws {
        StubURLProtocol.prime([.success(status: 200, body: optimisticWorkspace())])
        let model = AppModel(apiClient: makeClient())
        _ = await model.refreshWorkspace()
        StubURLProtocol.prime([.delayed(after: 0.1, status: 400, body: Data(#"{"error":"Rejected"}"#.utf8))])
        let accepted = await model.updateAgentSettings(.init(timezone: "UTC", locale: "en-US", signature: "Draft wording"))
        XCTAssertTrue(accepted, "Acceptance means the app owns the pending edit, not that the server committed it")
        XCTAssertEqual(model.workspace?.settings.agent.signature, "Draft wording")
        await model.edits.settle()
        XCTAssertEqual(model.workspace?.settings.agent.signature, "Original")
        XCTAssertEqual(model.edits.failures.count, 1)
        XCTAssertTrue(model.edits.failures.first?.draft.contains("Draft wording") == true)
        XCTAssertEqual(StubURLProtocol.attempts, ["PATCH"], "A failed write must not be replayed automatically")
    }

    @MainActor
    func testConcurrentPageOpensShareTheWorkspaceRead() async throws {
        StubURLProtocol.prime([.delayed(after: 0.15, status: 200, body: optimisticWorkspace())])
        let model = AppModel(apiClient: makeClient())
        async let first = model.refreshWorkspace()
        async let second = model.refreshWorkspace()
        let results = await [first, second]
        XCTAssertTrue(results.allSatisfy { $0 })
        XCTAssertEqual(StubURLProtocol.attempts, ["GET"])
    }

    @MainActor
    func testCancelledPageReadStillWarmsCacheForTheNextPage() async throws {
        StubURLProtocol.prime([.delayed(after: 0.2, status: 200, body: optimisticWorkspace())])
        let model = AppModel(apiClient: makeClient())
        let abandoned = Task { await model.refreshWorkspace() }
        try await Task.sleep(for: .milliseconds(30))
        abandoned.cancel()
        let opened = await model.refreshWorkspace()
        _ = await abandoned.value
        XCTAssertTrue(opened)
        XCTAssertNotNil(model.workspace)
        XCTAssertEqual(StubURLProtocol.attempts, ["GET"])
        XCTAssertNil(model.errorMessage)
    }
}

extension APIClientRetryTests {
    @MainActor
    func testWorkspaceReadFromBeforeSaveCannotOverwriteTheConfirmedEdit() async throws {
        StubURLProtocol.prime([.success(status: 200, body: optimisticWorkspace())])
        let model = AppModel(apiClient: makeClient())
        _ = await model.refreshWorkspace()
        StubURLProtocol.prime([], paths: [
            "/api/mobile/v1/workspace": [
                .delayed(after: 0.4, status: 200, body: optimisticWorkspace()),
                .success(status: 200, body: optimisticWorkspace(signature: "Latest"))
            ],
            "/api/mobile/v1/settings": [.delayed(after: 0.1, status: 200, body: Data(#"{"ok":true}"#.utf8))]
        ])
        let stale = Task { await model.refreshWorkspace() }
        try await Task.sleep(for: .milliseconds(30))
        _ = await model.updateAgentSettings(.init(timezone: "UTC", locale: "en-US", signature: "Latest"))
        await model.edits.settle()
        let appliedStale = await stale.value
        XCTAssertFalse(appliedStale)
        XCTAssertEqual(model.workspace?.settings.agent.signature, "Latest")
        XCTAssertEqual(StubURLProtocol.attempts.filter { $0 == "PATCH" }.count, 1)
        XCTAssertTrue(model.edits.failures.isEmpty)
    }
}

extension APIClientRetryTests {
    @MainActor
    func testSettingsSaveCommitsNativeFeedbackBeforeTheDelayedWriteFinishes() async throws {
        StubURLProtocol.prime([.success(status: 200, body: optimisticWorkspace())])
        let model = AppModel(apiClient: makeClient())
        _ = await model.refreshWorkspace()
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        let window = UIWindow(windowScene: scene)
        window.frame = scene.coordinateSpace.bounds
        let host = UIHostingController(rootView:
            NavigationStack { MoreView() }
                .overlay(alignment: .bottom) { MobileSaveFeedback(store: model.edits).padding(.bottom, 24) }
                .environment(model)
                .transaction { $0.animation = nil; $0.disablesAnimations = true })
        window.rootViewController = host
        window.makeKeyAndVisible()
        defer { window.isHidden = true; window.rootViewController = nil }
        try await Task.sleep(for: .milliseconds(500))
        window.layoutIfNeeded()
        // Hosted runners occasionally stall a single commit (218, 291 and
        // 427ms were seen against a typical 17-63ms). A real regression slows
        // every save, so a stalled sample gets up to two more saves.
        var samples: [Duration] = []
        for attempt in 1...3 {
            let signature = "Changed \(attempt)"
            StubURLProtocol.prime([
                .delayed(after: 1.5, status: 200, body: Data(#"{"ok":true}"#.utf8)),
                .success(status: 200, body: optimisticWorkspace(signature: signature))
            ])
            let started = ContinuousClock.now
            let accepted = await model.updateAgentSettings(.init(timezone: "UTC", locale: "en-US", signature: signature))
            await Task.yield()
            window.layoutIfNeeded()
            window.layer.displayIfNeeded()
            CATransaction.flush()
            let elapsed = ContinuousClock.now - started
            samples.append(elapsed)
            XCTAssertTrue(accepted)
            XCTAssertEqual(model.edits.pendingCount, 1, "Native feedback must commit while the write is still pending")
            if attempt == 1 {
                // Screenshot readback and image allocation are evidence collection,
                // not work performed by a tap in the app. Time them separately.
                let captureStarted = ContinuousClock.now
                var rendered = false
                let image = UIGraphicsImageRenderer(bounds: window.bounds).image { _ in
                    rendered = window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
                }
                XCTAssertTrue(rendered)
                XCTAssertEqual(model.edits.pendingCount, 1)
                print("Native settings save screenshot readback: \(ContinuousClock.now - captureStarted)")
                let attachment = XCTAttachment(image: image)
                attachment.name = "settings-save-before-backend-response"
                attachment.lifetime = .keepAlways
                add(attachment)
            }
            await model.edits.settle()
            XCTAssertEqual(model.workspace?.settings.agent.signature, signature)
            XCTAssertTrue(model.edits.failures.isEmpty)
            if elapsed < .milliseconds(200) { break }
        }
        print("Native settings save acceptance and layer commit: \(samples)")
        XCTAssertLessThan(try XCTUnwrap(samples.min()), .milliseconds(200),
            "Native save feedback commit exceeded the interaction budget on every attempt: \(samples)")
    }
}

extension APIClientRetryTests {
    @MainActor
    func testMemoryLibraryRetainsABoundedSetOfRecentQueries() async throws {
        let body = try JSONEncoder().encode(MemoryLibraryResponse.empty)
        StubURLProtocol.prime(Array(repeating: .success(status: 200, body: body), count: 12))
        let model = AppModel(apiClient: makeClient())
        for page in 1...12 {
            var query = MemoryLibraryQuery()
            query.page = page
            let response = await model.memoryLibrary(query)
            XCTAssertNotNil(response)
        }
        XCTAssertEqual(model.edits.visible.memoryLibraries.count, 8)
        XCTAssertNil(model.cachedMemoryLibrary(MemoryLibraryQuery()))
        var latest = MemoryLibraryQuery()
        latest.page = 12
        XCTAssertNotNil(model.cachedMemoryLibrary(latest))
    }
}

extension APIClientRetryTests {
    @MainActor
    func testProviderPageReadSurvivesAnUnrelatedSettingsSave() async throws {
        StubURLProtocol.prime([.success(status: 200, body: optimisticWorkspace())])
        let model = AppModel(apiClient: makeClient())
        _ = await model.refreshWorkspace()
        let providers = ModelProviderSettings(connections: [], models: [], mainModel: "loaded", fastModel: nil, voiceModel: nil, voicePresets: [])
        StubURLProtocol.prime([], paths: [
            "/api/mobile/v1/providers": [.delayed(after: 0.15, status: 200, body: try JSONEncoder().encode(providers))],
            "/api/mobile/v1/settings": [.delayed(after: 0.5, status: 200, body: Data(#"{"ok":true}"#.utf8))],
            "/api/mobile/v1/workspace": [.success(status: 200, body: optimisticWorkspace(signature: "Changed"))]
        ])
        let pageRead = Task { await model.refreshModelProviders() }
        try await Task.sleep(for: .milliseconds(30))
        _ = await model.updateAgentSettings(.init(timezone: "UTC", locale: "en-US", signature: "Changed"))
        let loaded = await pageRead.value
        XCTAssertTrue(loaded, "An unrelated save must not discard a page that is opening")
        XCTAssertEqual(model.modelProviders?.mainModel, "loaded")
        XCTAssertEqual(model.edits.pendingCount, 1)
        await model.edits.settle()
        XCTAssertTrue(model.edits.failures.isEmpty)
    }
}

extension APIClientRetryTests {
    @MainActor
    func testReadFromBeforeMemoryErasureCannotRestoreTheLibraryCache() async throws {
        let query = MemoryLibraryQuery()
        StubURLProtocol.prime([], paths: [
            "/api/mobile/v1/memory/library": [.delayed(after: 0.3, status: 200, body: try JSONEncoder().encode(MemoryLibraryResponse.empty))],
            "/api/mobile/v1/memory/profile": [.success(status: 200, body: Data(#"{"ok":true}"#.utf8))],
            "/api/mobile/v1/workspace": [.success(status: 200, body: optimisticWorkspace())]
        ])
        let model = AppModel(apiClient: makeClient())
        let staleRead = Task { await model.memoryLibrary(query) }
        try await Task.sleep(for: .milliseconds(30))
        let erased = await model.forgetLongTermMemory()
        XCTAssertTrue(erased)
        let result = await staleRead.value
        XCTAssertNil(result)
        XCTAssertNil(model.cachedMemoryLibrary(query), "A pre-erasure response must not restore erased cached content")
    }
}

extension APIClientRetryTests {
    @MainActor
    func testVoiceReadFromBeforeSamplePurgeCannotRestoreCachedSamples() async throws {
        let path = "/api/mobile/v1/memory/profile"
        let old = VoiceProfileResponse(voiceStats: .init(total: 3, auto: 1, uploaded: 2), voiceProfile: .empty)
        StubURLProtocol.prime([], paths: [
            path: [.held(status: 200, body: try JSONEncoder().encode(old)),
                   .success(status: 200, body: Data(#"{"ok":true}"#.utf8))],
            "/api/mobile/v1/workspace": [.success(status: 200, body: optimisticWorkspace())]
        ])
        let model = AppModel(apiClient: makeClient())
        let stale = Task { await model.voiceProfile() }
        let deadline = ContinuousClock.now + .seconds(2)
        while !StubURLProtocol.isHoldingResponse(path: path), ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(10))
        }
        XCTAssertTrue(StubURLProtocol.isHoldingResponse(path: path))
        let purged = await model.updateMemoryProfile(action: "purge-voice")
        XCTAssertTrue(purged)
        StubURLProtocol.releaseHeldResponse(path: path)
        let result = await stale.value
        XCTAssertNil(result, "A read started before the purge cannot restore old sample counts")
        XCTAssertNil(model.cachedVoiceProfile)
    }

    @MainActor
    func testMemoryErasureBlocksRetryOfAnEarlierFailedMemorySave() async throws {
        let path = "/api/mobile/v1/memory/profile"
        StubURLProtocol.prime([], paths: [
            path: [.held(status: 200, body: Data(#"{"ok":true}"#.utf8))],
            "/api/mobile/v1/workspace": [.success(status: 200, body: optimisticWorkspace())]
        ])
        let model = AppModel(apiClient: makeClient())
        var writes = 0
        model.edits.submit(title: "Memory correction", resources: [.memory], patch: { _ in }) {
            writes += 1
            throw APIError.server(status: 400, message: "Rejected")
        }
        await model.edits.settle()
        let failureID = try XCTUnwrap(model.edits.failures.first?.id)
        let erasure = Task { await model.forgetLongTermMemory() }
        let deadline = ContinuousClock.now + .seconds(2)
        while !StubURLProtocol.isHoldingResponse(path: path), ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(10))
        }
        XCTAssertTrue(StubURLProtocol.isHoldingResponse(path: path))
        model.edits.retry(failureID)
        await model.edits.settle()
        XCTAssertEqual(writes, 1, "A retry cannot recreate memory while erasure is in flight")
        StubURLProtocol.releaseHeldResponse(path: path)
        let erased = await erasure.value
        XCTAssertTrue(erased)
        XCTAssertTrue(model.edits.failures.isEmpty)
    }
}

extension APIClientRetryTests {
    @MainActor
    func testDeletingPersonInvalidatesOtherDossiersWithStaleMergeOptions() async throws {
        StubURLProtocol.prime([], paths: [
            "/api/mobile/v1/memory/people/removed": [.success(status: 200, body: Data(#"{"ok":true}"#.utf8))],
            "/api/mobile/v1/people": [.success(status: 200, body: Data(#"{"generatedAt":"now","people":[]}"#.utf8))],
            "/api/mobile/v1/workspace": [.success(status: 200, body: optimisticWorkspace())]
        ])
        let model = AppModel(apiClient: makeClient())
        model.edits.updateRemote { state in
            state.personProfiles["other"] = PersonProfileResponse(
                contact: .init(id: "other", name: "Other", aliases: [], relationship: "Friend", trust: "known"),
                occasions: [], mergeOptions: [.init(id: "removed", label: "Removed person")])
        }
        let accepted = await model.deletePerson(id: "removed")
        XCTAssertTrue(accepted)
        await model.edits.settle()
        XCTAssertNil(model.personProfiles["other"], "Deleting a person must invalidate cached references in other dossiers")
        XCTAssertTrue(model.edits.failures.isEmpty)
        XCTAssertEqual(StubURLProtocol.requests.filter { $0.0 == "DELETE" }.map { $0.1.path },
                       ["/api/mobile/v1/memory/people/removed"])
    }
}

extension APIClientRetryTests {
    func testPersonIdentityUpdateSendsDisplayedRevisionOnceAndPreservesConflict() async throws {
        let revision = String(repeating: "a", count: 64)
        StubURLProtocol.prime([
            .success(status: 409, body: Data(#"{"error":"conflict"}"#.utf8)),
        ])

        do {
            try await makeClient().updatePerson(
                id: "contact-1",
                person: PersonMutation(
                    name: "Rae New",
                    relationship: "friend",
                    aliases: "Rae",
                    expectedContactRevision: revision
                )
            )
            XCTFail("A stale displayed revision must remain a conflict")
        } catch APIError.server(let status, let message) {
            XCTAssertEqual(status, 409)
            XCTAssertEqual(message, "conflict")
        }

        XCTAssertEqual(StubURLProtocol.attempts, ["PATCH"])
        XCTAssertEqual(StubURLProtocol.urls.map(\.path), ["/api/mobile/v1/memory/people/contact-1"])
        let body = try XCTUnwrap(StubURLProtocol.bodies.first)
        let payload = try XCTUnwrap(JSONSerialization.jsonObject(with: body) as? [String: String])
        XCTAssertEqual(payload["expectedContactRevision"], revision)
        XCTAssertEqual(payload["name"], "Rae New")
        XCTAssertEqual(StubURLProtocol.bodies.count, 1, "A stale conflict is not automatically retried")
    }

    func testPersonIdentityUpdateWithoutRevisionStopsBeforeNetwork() async throws {
        StubURLProtocol.prime([])
        do {
            try await makeClient().updatePerson(
                id: "contact-1",
                person: PersonMutation(name: "Rae New", relationship: "friend", aliases: "Rae")
            )
            XCTFail("An identity update without a displayed revision must be refused")
        } catch APIError.invalidResponse {}
        XCTAssertTrue(StubURLProtocol.urls.isEmpty)
    }

    @MainActor
    func testPersonSaveConflictReturnsFailureWithoutChangingCachedSnapshot() async {
        let revision = String(repeating: "a", count: 64)
        let personID = "22222222-2222-4222-8222-222222222222"
        StubURLProtocol.prime([
            .success(status: 409, body: Data(#"{"error":"conflict"}"#.utf8)),
        ])
        let model = AppModel(apiClient: makeClient())
        model.edits.updateRemote { state in
            state.personProfiles[personID] = PersonProfileResponse(
                contact: PersonProfileContact(
                    id: personID,
                    name: "Rae",
                    aliases: ["R"],
                    relationship: "friend",
                    trust: "known",
                    identityRevision: revision
                ),
                occasions: [],
                mergeOptions: []
            )
        }

        let saved = await model.savePerson(
            id: personID,
            mutation: PersonMutation(
                name: "Rae New",
                relationship: "friend",
                aliases: "R",
                expectedContactRevision: revision
            )
        )

        XCTAssertFalse(saved, "A stale conflict is not treated as a successful save")
        XCTAssertEqual(model.edits.serverSnapshot.personProfiles[personID]?.contact.name, "Rae")
        XCTAssertEqual(model.errorMessage, "This person changed. Review the current details before applying your edit.")
        XCTAssertTrue(model.personIdentityReviewRequired)
        XCTAssertEqual(StubURLProtocol.attempts, ["PATCH"], "The failed update is not retried")
    }

    @MainActor
    func testExistingPersonSaveDoesNotCompleteBeforeServerAcknowledgement() async {
        let revision = String(repeating: "b", count: 64)
        let personID = "33333333-3333-4333-8333-333333333333"
        let mutationPath = "/api/mobile/v1/memory/people/\(personID)"
        StubURLProtocol.prime([], paths: [
            "/api/mobile/v1/workspace": [.success(status: 401, body: Data(#"{"error":"expired"}"#.utf8))],
            "/api/mobile/v1/people": [.success(status: 401, body: Data(#"{"error":"expired"}"#.utf8))],
            "/api/mobile/v1/memory/people/\(personID)": [
                .held(status: 200, body: Data(#"{"ok":true}"#.utf8)),
                .success(status: 401, body: Data(#"{"error":"expired"}"#.utf8)),
            ],
            "/api/mobile/v1/people/\(personID)": [.success(status: 401, body: Data(#"{"error":"expired"}"#.utf8))],
        ])
        let model = AppModel(apiClient: makeClient())
        var result: Bool?
        let save = Task { @MainActor in
            result = await model.savePerson(
                id: personID,
                mutation: PersonMutation(
                    name: "Sam New",
                    relationship: "friend",
                    aliases: "Sam",
                    expectedContactRevision: revision
                )
            )
        }

        for _ in 0..<100 where !StubURLProtocol.isHoldingResponse(path: mutationPath) {
            try? await Task.sleep(for: .milliseconds(10))
        }
        XCTAssertTrue(StubURLProtocol.isHoldingResponse(path: mutationPath))
        XCTAssertNil(result, "The editor must not dismiss while the save is unresolved")

        StubURLProtocol.releaseHeldResponse(path: mutationPath)
        await save.value
        XCTAssertEqual(result, true, "A successful server acknowledgement completes the save")
        XCTAssertEqual(StubURLProtocol.attempts.first, "PATCH")
    }
}

extension APIClientRetryTests {
    private enum CalendarPreflightDraftEdit: Equatable {
        case none
        case followUp
        case pendingFollowUp
        case pendingWhitespace
        case sameTextWrite
        case deferredEmpty
    }

    private func calendarPreflightState(owner: String, generation: Int) -> PhoneCalendarSharingState {
        let now = Date()
        var ownerCalendar = Calendar(identifier: .gregorian)
        ownerCalendar.timeZone = TimeZone(identifier: "America/Los_Angeles")!
        let today = ownerCalendar.startOfDay(for: now)
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        let roster = [SharedPhoneCalendar(id: "work", name: "Work", purpose: .commitments, timeZone: nil)]
        return PhoneCalendarSharingState(
            version: 1, ownerId: owner, publisherId: "publisher-\(owner)", generation: generation,
            enabled: true, consentVersion: 1, calendars: roster,
            updatedAt: formatter.string(from: now), capturedAt: formatter.string(from: now),
            receivedAt: formatter.string(from: now),
            timeMin: formatter.string(from: ownerCalendar.date(byAdding: .day, value: -7, to: today)!),
            timeMax: formatter.string(from: ownerCalendar.date(byAdding: .day, value: 46, to: today)!),
            complete: true, truncated: false, mutationId: nil
        )
    }

    @MainActor
    func testCalendarPreflightPreservesComposerDraftAndRecoversSubmittedText() async throws {
        enum ReadOutcome: Equatable { case ready, fallback, bindingLost }

        func exercise(
            _ label: String,
            outcome: ReadOutcome,
            edit: CalendarPreflightDraftEdit,
            initialStoredDraft: String = "",
            initialLocalDraft: String? = nil,
            holdChatFailure: Bool = false
        ) async throws {
            let owner = "calendar-draft-\(UUID().uuidString.lowercased())"
            let pauseKey = "assistant.phoneCalendarSharing.permissionPause.\(phoneCalendarScope(owner: owner))"
            defer { UserDefaults.standard.removeObject(forKey: pauseKey) }
            let suiteName = "assistant.calendar-draft-tests.\(UUID().uuidString)"
            let defaults = try XCTUnwrap(UserDefaults(suiteName: suiteName))
            defer { defaults.removePersistentDomain(forName: suiteName) }

            let initialState = calendarPreflightState(owner: owner, generation: 1)
            let acknowledgedState = calendarPreflightState(owner: owner, generation: 2)
            let store = PhoneCalendarSharingMemoryRecordStore()
            let scopeKey = phoneCalendarScope(owner: owner)
            _ = store.save(.init(
                publisherId: "publisher-\(owner)", generation: 1,
                pendingMutation: nil, pendingRevocation: nil, lastRead: nil, lastState: initialState
            ), scope: scopeKey)
            let source = PhoneCalendarSharingFixtureSource()
            let coordinator = PhoneCalendarSharingCoordinator(source: source, recordStore: store)
            let client = makeClient()
            defer {
                StubURLProtocol.releaseHeldResponse(path: "/api/mobile/v1/calendars")
                StubURLProtocol.releaseHeldResponse(path: "/api/mobile/v1/chat")
            }
            let chatFailure = Data(#"{"error":"Synthetic definite rejection"}"#.utf8)
            var calendarResponses: [StubURLProtocol.Outcome] = [
                .success(status: 200, body: try phoneCalendarRead(initialState, owner: owner)),
                .held(
                    status: outcome == .fallback ? 503 : 200,
                    body: outcome == .ready
                        ? try phoneCalendarRead(initialState, owner: owner)
                        : outcome == .bindingLost
                            ? try phoneCalendarRead(
                                calendarPreflightState(owner: "different-owner-\(owner)", generation: 1),
                                owner: "different-owner-\(owner)"
                            )
                            : Data(#"{"error":"Synthetic calendar read failure"}"#.utf8)
                )
            ]
            if outcome == .ready {
                calendarResponses.append(.success(
                    status: 200, body: try phoneCalendarMutation(acknowledgedState)
                ))
            }
            StubURLProtocol.prime([], paths: [
                "/api/mobile/v1/bootstrap": [.success(status: 200, body: try notificationBootstrap(owner: owner))],
                "/api/mobile/v1/overview": [.success(status: 401, body: Data())],
                "/api/mobile/v1/calendars": calendarResponses,
                "/api/mobile/v1/chat": [
                    holdChatFailure ? .held(status: 400, body: chatFailure) : .success(status: 400, body: chatFailure)
                ]
            ])
            let model = AppModel(
                apiClient: client,
                defaults: defaults,
                storeConnectionToken: { _ in },
                scheduleLocalNotification: { _, _, _, _, _, _ in true },
                phoneCalendarSharing: coordinator
            )
            model.scenePhaseDidChange(.background)
            await model.refreshAll(reportFailure: false)
            XCTAssertEqual(model.bootstrap?.identity.id, owner, "\(label): AppModel must have the owner-bound session")
            await coordinator.refresh(client: client, expectedOwnerID: owner, publishIfEnabled: false)
            XCTAssertTrue(coordinator.matchesBinding(client: client, expectedOwnerID: owner), "\(label): fixture must establish the real verified calendar binding")

            let draftScope = try XCTUnwrap(model.composerDraftScope)
            if !initialStoredDraft.isEmpty { model.saveComposerDraft(initialStoredDraft, in: draftScope) }
            let origin = try XCTUnwrap(model.composerDraftSnapshot(in: draftScope))
            var editorText = initialLocalDraft ?? initialStoredDraft
            var editorSnapshot = origin
            var editorIsVisible = true
            var stagedSubmission: ComposerDraftSubmissionProvenance?
            let context = ComposerDraftSubmissionContext(origin: origin, localDraft: editorText)
            XCTAssertEqual(context.mayStageSubmittedText, editorText.isEmpty && origin.text.isEmpty,
                           "\(label): only an actually empty local and stored composer is eligible for staging")
            var clearCallbacks = 0
            var clearWasAdopted = false
            let submittedText = "Original calendar question: what is on Work tomorrow?"
            model.send(
                submittedText,
                composerDraftContext: context,
                onComposerDraftStage: { submission in
                    guard let current = model.composerDraftSnapshot(in: draftScope),
                          let captured = origin.capturingSubmissionStage(
                            submission,
                            current: current,
                            localDraft: editorText,
                            activeScope: model.composerDraftScope,
                            isVisible: editorIsVisible
                          ) else { return }
                    stagedSubmission = captured
                },
                onComposerDraftClear: { callbackOrigin, cleared in
                    clearCallbacks += 1
                    guard let current = model.composerDraftSnapshot(in: draftScope) else { return }
                    guard let adopted = editorSnapshot.adoptingSubmissionClear(
                        cleared,
                        from: callbackOrigin,
                        current: current,
                        localDraft: editorText,
                        activeScope: model.composerDraftScope,
                        isVisible: editorIsVisible
                    ), callbackOrigin == origin else { return }
                    editorSnapshot = adopted
                    editorText = adopted.text
                    clearWasAdopted = true
                }
            )
            try await waitForHeldCalendarRequest()
            XCTAssertTrue(model.isPreparingCalendarContext, "\(label): send must wait on the held calendar preflight")
            XCTAssertEqual(StubURLProtocol.urls.filter { $0.path == "/api/mobile/v1/chat" }.count, 0, "\(label): no chat POST may start before preflight settles")
            XCTAssertEqual(model.composerDraft(in: draftScope), context.mayStageSubmittedText ? submittedText : initialStoredDraft,
                           "\(label): the real model stages only an empty initiating composer")
            if context.mayStageSubmittedText {
                let staged = try XCTUnwrap(stagedSubmission, "\(label): the visible initiating composer captures the real staging provenance")
                XCTAssertEqual(staged.origin, origin)
                XCTAssertEqual(staged.staged, model.composerDraftSnapshot(in: draftScope))
                XCTAssertEqual(staged.staged.text, submittedText)
            } else {
                XCTAssertNil(stagedSubmission, "\(label): a nonempty initiating composer has no staging provenance")
            }
            let competingOrigin = try XCTUnwrap(model.composerDraftSnapshot(in: draftScope))
            var competingClearCallbacks = 0
            model.send("Competing submission while preflight is held", composerDraftContext: .init(
                origin: competingOrigin, localDraft: competingOrigin.text
            )) { _, _ in competingClearCallbacks += 1 }
            XCTAssertEqual(competingClearCallbacks, 0, "\(label): a rejected competing submission cannot receive the initiating clear callback")
            XCTAssertEqual(StubURLProtocol.urls.filter { $0.path == "/api/mobile/v1/chat" }.count, 0,
                           "\(label): the held preflight admits only its initiating POST")

            switch edit {
            case .none:
                break
            case .followUp:
                editorText = "Follow-up typed while the calendar read is pending"
                editorSnapshot = try XCTUnwrap(
                    model.saveComposerDraftChange(editorText, currentDraft: editorText, in: draftScope),
                    "\(label): current follow-up is accepted by the real composer onChange path"
                )
                if let stagedSubmission {
                    let lifecycleBase = origin.lifecycleFlushSnapshot(localDraft: editorText, submission: stagedSubmission)
                    XCTAssertEqual(lifecycleBase, stagedSubmission.staged)
                    let currentBeforeRejectedFlush = try XCTUnwrap(model.composerDraftSnapshot(in: draftScope))
                    XCTAssertNil(model.saveComposerDraft(editorText, in: draftScope, ifUnchangedFrom: lifecycleBase),
                                 "\(label): lifecycle flush cannot overwrite a newer stored edit")
                    XCTAssertEqual(try XCTUnwrap(model.composerDraftSnapshot(in: draftScope)), currentBeforeRejectedFlush,
                                   "\(label): a rejected lifecycle flush leaves the newer storage snapshot untouched")
                }
            case .pendingFollowUp, .pendingWhitespace:
                editorText = edit == .pendingWhitespace ? " \n" : "Follow-up typed before onChange while calendar is pending"
                // This is the ChatView disappearance path: the final editor
                // value is local but its ordinary onChange has not reached the
                // model, so the lifecycle flush owns the only write.
                editorIsVisible = false
                let lifecycleBase = origin.lifecycleFlushSnapshot(localDraft: editorText, submission: stagedSubmission)
                XCTAssertEqual(lifecycleBase, stagedSubmission?.staged,
                               "\(label): pending nonempty local text selects only its own staged snapshot")
                let flushed = try XCTUnwrap(
                    model.saveComposerDraft(editorText, in: draftScope, ifUnchangedFrom: lifecycleBase),
                    "\(label): the real lifecycle CAS persists a pending edit before preflight settles"
                )
                editorSnapshot = flushed
                XCTAssertEqual(flushed.text, editorText)
                XCTAssertNil(model.saveComposerDraft(editorText, in: draftScope, ifUnchangedFrom: lifecycleBase),
                             "\(label): the same stage token cannot flush twice")
            case .sameTextWrite:
                editorText = submittedText
                let sameTextWrite = try XCTUnwrap(
                    model.saveComposerDraftChange(submittedText, currentDraft: submittedText, in: draftScope),
                    "\(label): a same-text store write still advances the real snapshot revision"
                )
                editorSnapshot = sameTextWrite
                XCTAssertEqual(sameTextWrite.text, submittedText)
                let lifecycleBase = origin.lifecycleFlushSnapshot(localDraft: editorText, submission: stagedSubmission)
                XCTAssertNil(model.saveComposerDraft(editorText, in: draftScope, ifUnchangedFrom: lifecycleBase),
                             "\(label): a same-text newer write rejects the stale lifecycle token")
                XCTAssertEqual(try XCTUnwrap(model.composerDraftSnapshot(in: draftScope)), sameTextWrite,
                               "\(label): same-text CAS rejection leaves its newer revision untouched")
            case .deferredEmpty:
                // Models the composer onChange empty write arriving after send staged
                // the original text but before the held preflight returns.
                editorText = ""
                editorSnapshot = try XCTUnwrap(
                    model.saveComposerDraftChange(editorText, currentDraft: editorText, in: draftScope),
                    "\(label): current deferred empty write is accepted by the real composer onChange path"
                )
            }
            let draftAfterEdit = edit == .followUp ? editorText
                : edit == .pendingFollowUp || edit == .pendingWhitespace ? editorText
                : edit == .sameTextWrite ? submittedText
                : edit == .deferredEmpty ? ""
                : context.mayStageSubmittedText ? submittedText : initialStoredDraft
            XCTAssertEqual(model.composerDraft(in: draftScope), draftAfterEdit,
                           "\(label): the test edit reaches the real model draft store before preflight completes")
            let snapshotAfterEdit = try XCTUnwrap(model.composerDraftSnapshot(in: draftScope))

            StubURLProtocol.releaseHeldResponse(path: "/api/mobile/v1/calendars")
            let preflightDeadline = ContinuousClock.now + .seconds(5)
            while model.isPreparingCalendarContext, ContinuousClock.now < preflightDeadline {
                try await Task.sleep(for: .milliseconds(10))
            }
            XCTAssertFalse(model.isPreparingCalendarContext, "\(label): preflight must settle")

            if outcome == .bindingLost {
                XCTAssertFalse(coordinator.isOwnerVerified, "\(label): a valid read for a different owner clears the verified binding")
                XCTAssertEqual(model.composerDraftScope, draftScope, "\(label): losing the calendar binding must not reset the AppModel draft session")
                XCTAssertEqual(model.composerDraft(in: draftScope), draftAfterEdit,
                               "\(label): the early exit leaves the staged request or lifecycle-flushed edit intact")
                XCTAssertEqual(model.composerDraftSnapshot(in: draftScope), snapshotAfterEdit,
                               "\(label): owner-binding loss does not mutate the draft snapshot")
                XCTAssertEqual(clearCallbacks, 0, "\(label): no clear callback runs when coordinator identity is lost")
                XCTAssertEqual(StubURLProtocol.urls.filter { $0.path == "/api/mobile/v1/chat" }.count, 0,
                               "\(label): binding loss before readiness must not post the original message")
                XCTAssertEqual(StubURLProtocol.requests.filter { $0.1.path == "/api/mobile/v1/calendars" }.map { $0.0 },
                               ["GET", "GET"], "\(label): the public owner-verification refresh is the only preflight request")
                return
            }

            if edit == .none, let stagedSubmission {
                XCTAssertEqual(origin.lifecycleFlushSnapshot(localDraft: "", submission: stagedSubmission), origin,
                               "\(label): an untouched empty composer cannot use the staging token to flush submitted text")
                XCTAssertNil(model.saveComposerDraft("", in: draftScope, ifUnchangedFrom: origin),
                             "\(label): the untouched editor's origin is stale after staging and cannot clear the staged text")
            }

            if holdChatFailure {
                let chatDeadline = ContinuousClock.now + .seconds(3)
                while !StubURLProtocol.isHoldingResponse(path: "/api/mobile/v1/chat"), ContinuousClock.now < chatDeadline {
                    await Task.yield()
                }
                XCTAssertTrue(StubURLProtocol.isHoldingResponse(path: "/api/mobile/v1/chat"), "\(label): chat failure must be held after preflight has completed")
                XCTAssertEqual(clearCallbacks, 1, "\(label): the successful clear CAS reports once")
                XCTAssertTrue(clearWasAdopted, "\(label): the visible composer adopts the production clear snapshot")
                let clearSnapshot = try XCTUnwrap(model.composerDraftSnapshot(in: draftScope))
                XCTAssertEqual(clearSnapshot.text, "")
                // A delayed onChange of the already-empty editor may follow the
                // clear callback. It must not replace the submitted message or
                // the separately tracked recovery when the POST fails.
                if let saved = model.saveComposerDraftChange("", currentDraft: editorText, in: draftScope) {
                    editorSnapshot = saved
                }
                XCTAssertEqual(model.composerDraft(in: draftScope), "")
                XCTAssertNotEqual(editorSnapshot, clearSnapshot,
                                  "\(label): the late empty onChange is a distinct CAS revision even though its text matches")
                StubURLProtocol.releaseHeldResponse(path: "/api/mobile/v1/chat")
            }

            let settlementDeadline = ContinuousClock.now + .seconds(5)
            while model.isSending, ContinuousClock.now < settlementDeadline {
                try await Task.sleep(for: .milliseconds(10))
            }
            XCTAssertFalse(model.isSending, "\(label): a definite 400 must settle without retry")
            XCTAssertEqual(StubURLProtocol.urls.filter { $0.path == "/api/mobile/v1/chat" }.count, 1, "\(label): the original message is posted exactly once")
            let chatIndex = try XCTUnwrap(StubURLProtocol.urls.firstIndex { $0.path == "/api/mobile/v1/chat" })
            let request = try XCTUnwrap(JSONSerialization.jsonObject(with: StubURLProtocol.bodies[chatIndex]) as? [String: Any])
            let messages = try XCTUnwrap(request["messages"] as? [[String: Any]])
            let parts = try XCTUnwrap(messages.first?["parts"] as? [[String: Any]])
            XCTAssertEqual(parts.first?["text"] as? String, submittedText, "\(label): draft changes cannot rewrite the in-flight request")
            XCTAssertEqual(model.messages.filter { $0.role == .user && $0.text == submittedText }.count, 1)
            XCTAssertTrue(model.hasComposerRecovery(in: draftScope), "\(label): recovery is retained in the real draft store")
            let expectedStoredAfterSettlement = edit == .followUp || edit == .pendingFollowUp || edit == .pendingWhitespace ? editorText
                : edit == .sameTextWrite ? submittedText
                : context.mayStageSubmittedText ? "" : initialStoredDraft
            XCTAssertEqual(model.composerDraft(in: draftScope), expectedStoredAfterSettlement,
                           "\(label): the in-flight turn preserves the current unrelated stored draft")
            XCTAssertEqual(clearCallbacks, origin.text.isEmpty && editorText.isEmpty && edit != .deferredEmpty ? 1 : 0,
                           "\(label): the callback is emitted only when the original empty snapshot was successfully cleared")
            if clearCallbacks > 0 {
                XCTAssertTrue(clearWasAdopted, "\(label): the app-level callback must pass the same visible-scope CAS adoption used by ChatView")
            }

            let recoverySnapshot = try XCTUnwrap(model.composerDraftSnapshot(in: draftScope))
            XCTAssertEqual(editorSnapshot.scope, recoverySnapshot.scope)
            XCTAssertEqual(editorSnapshot.revision, recoverySnapshot.revision,
                           "\(label): own-clear handoff or current edit must retain the actual draft revision")
            XCTAssertEqual(editorSnapshot.text, recoverySnapshot.text)
            if !editorIsVisible {
                // The test models the editor as gone after its lifecycle flush.
                // It checks AppModel recovery retention only; it does not claim
                // SwiftUI cannot deliver a queued onChange after onDisappear.
                XCTAssertTrue(model.hasComposerRecovery(in: draftScope),
                              "\(label): the failed submitted message remains recoverable after its editor disappears")
                XCTAssertEqual(model.composerDraft(in: draftScope), expectedStoredAfterSettlement,
                               "\(label): disappearance does not run a later visible-editor recovery adoption")
            } else {
                let adoptedRecovery = editorSnapshot.adoptingRecoverySnapshot(recoverySnapshot, localDraft: editorText)
                let shouldAdoptRecovery = editorText == recoverySnapshot.text
                XCTAssertEqual(adoptedRecovery != nil, shouldAdoptRecovery,
                               "\(label): real editor state adopts recovery only when its local text still matches the prior snapshot")
                let shouldRestoreRecovery = shouldAdoptRecovery
                    && editorText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                if let adoptedRecovery {
                    editorSnapshot = adoptedRecovery
                    if let restored = model.restoreComposerRecovery(
                        in: draftScope, replacing: editorText, ifUnchangedFrom: adoptedRecovery
                    ) {
                        editorSnapshot = restored
                        editorText = restored.text
                        if let persisted = model.saveComposerDraftChange(editorText, currentDraft: editorText, in: draftScope) {
                            editorSnapshot = persisted
                        }
                    }
                }

                if shouldRestoreRecovery {
                    XCTAssertEqual(editorText, submittedText, "\(label): blank editor restores the failed message through the snapshot CAS")
                    XCTAssertEqual(model.composerDraft(in: draftScope), submittedText)
                    XCTAssertFalse(model.hasComposerRecovery(in: draftScope), "\(label): successful recovery restore consumes the saved copy once")
                    XCTAssertNil(model.restoreComposerRecovery(
                        in: draftScope, replacing: editorText, ifUnchangedFrom: editorSnapshot
                    ), "\(label): a consumed recovery cannot be restored twice")
                } else {
                    XCTAssertEqual(model.composerDraft(in: draftScope), expectedStoredAfterSettlement,
                                   "\(label): nonempty or stale local editor text is not overwritten by recovery")
                    XCTAssertTrue(model.hasComposerRecovery(in: draftScope), "\(label): rejected automatic restore keeps the recovery available")
                    XCTAssertEqual(model.composerDraftSnapshot(in: draftScope), recoverySnapshot)
                    if let initialLocalDraft {
                        XCTAssertEqual(editorText, initialLocalDraft)
                        let closed = try XCTUnwrap(model.saveComposerDraft(
                            editorText, in: draftScope, ifUnchangedFrom: editorSnapshot
                        ))
                        XCTAssertEqual(closed.text, initialLocalDraft)
                        XCTAssertEqual(closed.recoveryRevision, recoverySnapshot.recoveryRevision)
                        XCTAssertTrue(model.hasComposerRecovery(in: draftScope))
                    }
                }
            }
            if outcome == .ready {
                XCTAssertEqual(source.shareQueryCount, 1, "\(label): the ready path publishes using the synthetic EventKit source once")
                XCTAssertEqual(StubURLProtocol.requests.filter { $0.1.path == "/api/mobile/v1/calendars" }.map { $0.0 },
                               ["GET", "GET", "PUT"], "\(label): the ready preflight publishes its refreshed snapshot")
            } else {
                XCTAssertEqual(source.shareQueryCount, 0, "\(label): a failed read must not publish calendar contents")
                XCTAssertEqual(StubURLProtocol.requests.filter { $0.1.path == "/api/mobile/v1/calendars" }.map { $0.0 },
                               ["GET", "GET"], "\(label): failed preflight must not publish calendar contents")
            }
        }

        for outcome in [ReadOutcome.ready, .fallback] {
            try await exercise("\(outcome)-no-edit", outcome: outcome, edit: .none)
            try await exercise("\(outcome)-follow-up", outcome: outcome, edit: .followUp)
            try await exercise("\(outcome)-deferred-empty", outcome: outcome, edit: .deferredEmpty)
        }
        try await exercise("ready-after-completion-empty-write", outcome: .ready, edit: .none, holdChatFailure: true)
        try await exercise("ready-preset-nonempty", outcome: .ready, edit: .none,
                           initialStoredDraft: "Existing local draft")
        try await exercise("ready-pending-whitespace", outcome: .ready, edit: .none,
                           initialLocalDraft: "   \n")
        try await exercise("ready-pending-unsaved-follow-up", outcome: .ready, edit: .pendingFollowUp)
        try await exercise("ready-pending-unsaved-whitespace", outcome: .ready, edit: .pendingWhitespace)
        try await exercise("ready-same-text-concurrent-write", outcome: .ready, edit: .sameTextWrite)
        try await exercise("ready-binding-lost", outcome: .bindingLost, edit: .none)
        try await exercise("binding-lost-pending-unsaved-follow-up", outcome: .bindingLost, edit: .pendingFollowUp)
        try await exercise("binding-lost-pending-unsaved-whitespace", outcome: .bindingLost, edit: .pendingWhitespace)
    }
}

extension APIClientRetryTests {
    func testReviewedEmailApprovalPostsChoiceAndRevisionOnce() async throws {
        StubURLProtocol.prime([.success(status: 409, body: Data(#"{"error":"Review changed"}"#.utf8))])
        do {
            _ = try await makeClient().approveReviewedEmail(id: "approval", revision: String(repeating: "a", count: 64), choice: "rewrite")
            XCTFail("A stale review cannot be approved.")
        } catch {}
        XCTAssertEqual(StubURLProtocol.attempts, ["POST"])
        let body = try XCTUnwrap(JSONSerialization.jsonObject(with: try XCTUnwrap(StubURLProtocol.bodies.first)) as? [String: Any])
        XCTAssertEqual(body["action"] as? String, "approve_email_body")
        XCTAssertEqual(body["payload"] as? [String: String], ["revision": String(repeating: "a", count: 64), "choice": "rewrite"])
    }

    func testOwnerCallGrantFinalUsesExactlyThreeFieldsAndNoAutomaticTransportRetry() async throws {
        StubURLProtocol.prime([.failure(URLError(.timedOut))])
        do {
            _ = try await makeClient().approveOwnerCallNumberGrant(id: "approval", reviewToken: "sealed-review")
            XCTFail("A lost final response must remain ambiguous.")
        } catch {}
        XCTAssertEqual(StubURLProtocol.attempts, ["POST"])
        let payload = try XCTUnwrap(JSONSerialization.jsonObject(with: try XCTUnwrap(StubURLProtocol.bodies.first)) as? [String: String])
        XCTAssertEqual(payload, ["action": "approve_reusable_call_v2", "reviewToken": "sealed-review", "acknowledgement": "owner_call_action_and_limits_any_answerer_v2"])
    }

    func testOwnerCallGrantPreviewAndRecoveryUseExplicitV2ActionsWithoutMutationRetry() async throws {
        let denied = Data(#"{"error":"operation unavailable"}"#.utf8)
        let limits = OwnerCallGrantLimits.defaults
        StubURLProtocol.prime([.success(status: 409, body: denied)])
        do { _ = try await makeClient().previewOwnerCallNumberGrant(id: "approval", validityChoice: "7d", limits: limits) }
        catch {}
        XCTAssertEqual(StubURLProtocol.attempts, ["POST"])
        let preview = try XCTUnwrap(JSONSerialization.jsonObject(with: try XCTUnwrap(StubURLProtocol.bodies.first)) as? [String: Any])
        XCTAssertEqual(preview["action"] as? String, "preview_reusable_call_v2")
        XCTAssertEqual(preview["validityChoice"] as? String, "7d")
        XCTAssertEqual(preview["limits"] as? [String: Int], [
            "maxCallsPerHour": limits.maxCallsPerHour,
            "maxCallsPerDay": limits.maxCallsPerDay,
            "maxCostUsdMicrosPerCall": limits.maxCostUsdMicrosPerCall,
            "maxCostUsdMicrosPerDay": limits.maxCostUsdMicrosPerDay,
        ])

        StubURLProtocol.prime([.success(status: 409, body: denied)])
        do { _ = try await makeClient().checkOwnerCallGrantOperation(id: "approval") }
        catch {}
        XCTAssertEqual(StubURLProtocol.attempts, ["POST"])
        let check = try XCTUnwrap(JSONSerialization.jsonObject(with: try XCTUnwrap(StubURLProtocol.bodies.first)) as? [String: String])
        XCTAssertEqual(check, ["action": "check_reusable_call_v2"])

        StubURLProtocol.prime([.success(status: 409, body: denied)])
        do { _ = try await makeClient().closeOwnerCallGrantOperation(id: "approval", closeToken: "sealed-close") }
        catch {}
        XCTAssertEqual(StubURLProtocol.attempts, ["POST"])
        let close = try XCTUnwrap(JSONSerialization.jsonObject(with: try XCTUnwrap(StubURLProtocol.bodies.first)) as? [String: String])
        XCTAssertEqual(close, [
            "action": "close_reusable_call_v2",
            "acknowledgement": "close_this_permission_operation_only_v1",
            "closeToken": "sealed-close",
            "confirmation": "confirmed",
        ])
    }

    func testOwnerCallGrantRecoveryCheckPreservesUncheckedAvailability() async throws {
        StubURLProtocol.prime([.success(status: 200, body: Data(#"{"ok":true,"status":"committed","permission":"saved","availability":"unchecked","grantId":"grant","closeToken":null,"checkedAt":"2026-10-28T12:00:00.000Z"}"#.utf8))])
        let result = try await makeClient().checkOwnerCallGrantOperation(id: "resolved-approval")
        XCTAssertTrue(result.ok)
        XCTAssertEqual(result.status, "committed")
        XCTAssertEqual(result.permission, "saved")
        XCTAssertEqual(result.availability, "unchecked")
        XCTAssertEqual(StubURLProtocol.attempts, ["POST"])
    }

    @MainActor
    func testOwnerCallGrantStale409IsDistinctFromDisabled409AndUnknownTransportResult() async throws {
        let stale = "This review expired or changed. Review again."
        let ambiguous = "The result is not confirmed. Check the permission operation before reviewing again."
        for message in [stale, "Reusable owner-number calls are disabled."] {
            StubURLProtocol.prime([.success(status: 409, body: try JSONSerialization.data(withJSONObject: ["error": message]))])
            let model = AppModel(apiClient: makeClient())
            let result = await model.approveOwnerCallNumberGrant(id: "approval", reviewToken: "sealed-review")
            XCTAssertEqual(result, message == stale ? stale : ambiguous)
            XCTAssertEqual(StubURLProtocol.attempts.filter { $0 == "POST" }.count, 1)
        }
    }
}


extension APIClientRetryTests {
    @MainActor
    func testHeldOwnerCallResponsesUseTheProductionPublicationBoundary() async throws {
        func item(id: String = "owner-call-review", source: JSONValue = .object(["brief": .string("original")]), fingerprint: String = "source-v1") -> PendingApproval {
            PendingApproval(approval: ApprovalRecord(id: id, taskId: "task", shortCode: "A1", summary: "Synthetic call", payload: source, resolutionPayload: nil, status: "pending", requestedAt: "2026-10-23T12:00:00Z", resolvedAt: nil, resolvedVia: nil, expiresAt: "2099-10-23T12:00:00Z"), taskType: "chat_turn", taskTrust: "owner", toolName: "phone.call", decision: .null, ownerNumberGrantAvailable: true, ownerCallSourceFingerprint: fingerprint)
        }
        func projection(_ pending: [PendingApproval]) throws -> OverviewResponse {
            try JSONDecoder().decode(OverviewResponse.self, from: overviewBody(pending: pending))
        }
        let receiptBody = Data(#"{"ok":true,"taskId":"task","toolCallId":"tool","approvalId":"owner-call-review","ownerCallNumberGrant":{"policyId":"policy","grantId":"grant","expiresAt":"2099-10-30T12:00:00Z"}}"#.utf8)
        for phase in ["preview-error", "final-success", "final-error"] {
            for change in ["live", "source", "approval", "connection", "validity", "limits", "disappear", "new-review", "post-write-removal"] {
                let label = "\(phase)/\(change)"
                let approvalID = "owner-call-review-\(phase)-\(change)"
                let path = "/api/mobile/v1/approvals/\(approvalID)"
                let client = makeClient()
                let model = AppModel(apiClient: client)
                let original = item(id: approvalID)
                model.installOwnerCallReviewProjectionForTesting(try projection([original]), connectionRevision: 0)
                let origin = OwnerCallReviewSourceIdentity(approvalID: original.id, source: original.approval.payload, sourceFingerprint: original.ownerCallSourceFingerprint, connectionRevision: 0)
                let lease = OwnerCallReviewPublicationLease()
                let operation = lease.begin(source: origin, validityChoice: "7d")
                var publications: [String] = []
                var successfulReceipt: ApprovalResult?
                let status = phase == "final-success" ? 200 : 409
                let successfulBody = Data(String(decoding: receiptBody, as: UTF8.self).replacingOccurrences(of: "owner-call-review", with: approvalID).utf8)
                let body = phase == "final-success" ? successfulBody : Data(#"{"error":"This review expired or changed. Review again."}"#.utf8)
                StubURLProtocol.prime([], paths: [path: [.held(status: status, body: body)]])
                let completion = Task {
                    do {
                        if phase == "preview-error" { _ = try await client.previewOwnerCallNumberGrant(id: original.id, validityChoice: "7d") }
                        else { successfulReceipt = try await client.approveOwnerCallNumberGrant(id: original.id, reviewToken: "sealed-review") }
                        lease.publish(operation, currentSource: { model.ownerCallReviewSourceIsCurrent(origin) }) { publications.append("saved/working=false") }
                    } catch {
                        lease.publish(operation, currentSource: { model.ownerCallReviewSourceIsCurrent(origin) }) { publications.append("error/working=false") }
                    }
                }
                defer {
                    lease.invalidate()
                    StubURLProtocol.retireHeldResponse(path: path, testCaseID: testCaseID)
                    completion.cancel()
                }
                let clock = ContinuousClock()
                let deadline = clock.now.advanced(by: .seconds(2))
                while !StubURLProtocol.isHoldingResponse(path: path), clock.now < deadline {
                    try await Task.sleep(for: .milliseconds(1))
                }
                guard StubURLProtocol.isHoldingResponse(path: path) else {
                    XCTFail("Owned held response did not become ready before its monotonic deadline: " + label)
                    throw URLError(.timedOut)
                }
                switch change {
                case "source": model.installOwnerCallReviewProjectionForTesting(try projection([item(id: approvalID, source: .object(["brief": .string("changed")]), fingerprint: "source-v2")]), connectionRevision: 0)
                case "approval": model.installOwnerCallReviewProjectionForTesting(try projection([item(id: "replacement")]), connectionRevision: 0)
                case "connection": model.installOwnerCallReviewProjectionForTesting(try projection([original]), connectionRevision: 1)
                case "validity": _ = lease.begin(source: origin, validityChoice: "30d")
                case "limits": _ = lease.begin(source: origin, validityChoice: "7d", limits: OwnerCallGrantLimits(maxCallsPerHour: 2, maxCallsPerDay: 3, maxCostUsdMicrosPerCall: 1_000_000, maxCostUsdMicrosPerDay: 3_000_000))
                case "disappear": lease.invalidate()
                case "new-review": _ = lease.begin(source: origin, validityChoice: "7d")
                case "post-write-removal": model.installOwnerCallReviewProjectionForTesting(try projection([]), connectionRevision: 0)
                default: break
                }
                StubURLProtocol.releaseHeldResponse(path: path)
                await completion.value
                XCTAssertEqual(publications.count, change == "live" ? 1 : 0, label)
                if phase == "final-success" { XCTAssertEqual(successfulReceipt?.approvalId, original.id, "A retired view must not undo or misclassify the durable response: " + label) }
                XCTAssertEqual(StubURLProtocol.attempts, ["POST"], label)
            }
        }
    }
}

private final class MemoryDraftKeyVaultFixture: CardFormDraftKeyVault, @unchecked Sendable {
    private let lock = NSLock()
    private var keys: [String: SymmetricKey] = [:]
    private var closed = Set<String>()

    func assertOpen(partition: String) throws {
        try lock.withLock {
            if closed.contains(partition) { throw EncryptedCardFormDraftStorageError.partitionClosed }
        }
    }

    func key(for partition: String, createIfMissing: Bool) throws -> SymmetricKey {
        try lock.withLock {
            if closed.contains(partition) { throw EncryptedCardFormDraftStorageError.partitionClosed }
            if let key = keys[partition] { return key }
            guard createIfMissing else { throw EncryptedCardFormDraftStorageError.keyUnavailable }
            let key = SymmetricKey(size: .bits256)
            keys[partition] = key
            return key
        }
    }

    func close(partition: String) throws {
        lock.withLock {
            keys.removeValue(forKey: partition)
            closed.insert(partition)
        }
    }
}

private actor NativeCorrectionStorageFixture: NativeMemoryCorrectionStorage {
    private var records: [NativeMemoryCorrectionRecoveryRecord]
    private(set) var queriedMemoryIDs: [String] = []

    init(records: [NativeMemoryCorrectionRecoveryRecord] = []) {
        self.records = records
    }

    func saveBeforeDispatch(_ record: NativeMemoryCorrectionRecoveryRecord) async throws {
        records.removeAll { $0.serverIdentity == record.serverIdentity && $0.target == record.target }
        records.append(record)
    }

    func loadPending(serverIdentity: String, target: NativeMemoryCorrectionRecoveryRecord.Target) async throws -> NativeMemoryCorrectionRecoveryRecord? {
        queriedMemoryIDs.append(target.memoryID)
        return records.first { $0.serverIdentity == serverIdentity && $0.target == target }
    }

    func remove(serverIdentity: String, target: NativeMemoryCorrectionRecoveryRecord.Target, operationID: String,
                disposition: NativeMemoryCorrectionRecoveryTerminalDisposition) async throws {
        records.removeAll {
            $0.serverIdentity == serverIdentity && $0.target == target && $0.operation.operationID == operationID
        }
    }
}


extension APIClientRetryTests {
    @MainActor
    func testB3ForegroundReconcilesOnlyAnExactInterruptedBackgroundCaptureBeforePublishing() async throws {
        let owner = "b3-foreground-\(UUID().uuidString)"
        let scope = phoneCalendarScope(owner: owner)
        defer { UserDefaults.standard.removeObject(forKey: "assistant.phoneCalendarSharing.permissionPause.\(scope)") }
        let path = "/api/mobile/v1/calendars"
        let now = try XCTUnwrap(ISO8601DateFormatter().date(from: "2026-10-22T18:00:00Z"))
        let capture = "2026-10-22T18:00:00.000Z"
        let newer = "2026-10-23T00:00:00.000Z"
        let client = makeClient()
        let source = PhoneCalendarSharingFixtureSource()
        let store = PhoneCalendarSharingMemoryRecordStore()
        let encoder = JSONEncoder()
        let binding = PhoneCalendarBackgroundBinding(ownerID: owner, scope: scope, publisherID: "phone-a", generation: 1)

        func read(_ at: String?, publisher: String = "phone-a", generation: Int = 1,
                  calendar: String = "work", consent: Int = 1, complete: Bool = true) -> PhoneCalendarSharingRead {
            let roster = [SharedPhoneCalendar(id: calendar, name: "Work", purpose: .unspecified, timeZone: "UTC")]
            let state = PhoneCalendarSharingState(
                version: 1, ownerId: owner, publisherId: publisher, generation: generation, enabled: true,
                consentVersion: consent, calendars: roster, updatedAt: capture, capturedAt: at, receivedAt: at,
                timeMin: "2026-10-15T00:00:00.000Z", timeMax: "2026-12-07T00:00:00.000Z",
                complete: complete, truncated: false, mutationId: nil
            )
            return .init(ownerId: owner, ownerEmail: "owner@example.test", timeZone: "UTC",
                         state: state, snapshotAvailable: at != nil)
        }
        func coordinator(at date: Date) -> PhoneCalendarSharingCoordinator {
            .init(source: source, recordStore: store, now: { date })
        }
        let original = read(nil)
        let configured = PhoneCalendarSharingLocalRecord(publisherId: binding.publisherID, generation: 1,
            pendingMutation: nil, pendingRevocation: nil, lastRead: original, lastState: original.state)
        XCTAssertTrue(store.save(configured, scope: scope))

        // The PUT reaches the server, but its readback is interrupted.
        let committed = read(capture)
        StubURLProtocol.prime([], paths: [path: [
            .success(status: 200, body: try encoder.encode(original)),
            .success(status: 200, body: try phoneCalendarMutation(XCTUnwrap(committed.state))),
            .failure(URLError(.notConnectedToInternet))
        ]])
        let background = await coordinator(at: now).refreshInBackground(client: client, binding: binding) { true }
        XCTAssertFalse(background)
        let interrupted = try XCTUnwrap(store.load(scope: scope))
        XCTAssertEqual(interrupted.pendingBackgroundCapture, capture)
        XCTAssertNil(interrupted.backgroundReceipt)

        // By the next app open the original capture is stale, but was valid at receipt.
        let foreground = coordinator(at: now.addingTimeInterval(6 * 3600))
        StubURLProtocol.prime([], paths: [path: [
            .success(status: 200, body: try encoder.encode(committed)),
            .success(status: 200, body: try phoneCalendarMutation(XCTUnwrap(read(newer).state)))
        ]])
        await foreground.refresh(client: client, expectedOwnerID: owner, publishIfEnabled: true)
        XCTAssertEqual(StubURLProtocol.attempts, ["GET", "PUT"])
        XCTAssertEqual(StubURLProtocol.requests.first?.1.query, "verifySnapshot=1")
        XCTAssertEqual(foreground.lastBackgroundReceipt, capture)
        let recovered = try XCTUnwrap(store.load(scope: scope))
        XCTAssertEqual(recovered.lastState?.capturedAt, newer)
        XCTAssertNil(recovered.pendingBackgroundCapture)
        XCTAssertEqual(recovered.backgroundReceipt?.capturedAt, capture)
        XCTAssertNil(recovered.lastRead?.snapshotAvailable)

        // A manual PUT at the same timestamp as a failed background attempt
        // must not satisfy the old intent on a later read.
        XCTAssertTrue(store.save(interrupted, scope: scope))
        let manual = coordinator(at: now)
        StubURLProtocol.prime([], paths: [path: [
            .success(status: 200, body: try encoder.encode(original)),
            .success(status: 200, body: try phoneCalendarMutation(XCTUnwrap(committed.state))),
            .success(status: 200, body: try encoder.encode(committed))
        ]])
        await manual.refresh(client: client, expectedOwnerID: owner, publishIfEnabled: true)
        await manual.refresh(client: client, expectedOwnerID: owner, publishIfEnabled: false)
        XCTAssertEqual(StubURLProtocol.attempts, ["GET", "PUT", "GET"])
        XCTAssertEqual(StubURLProtocol.requests.first?.1.query, "verifySnapshot=1")
        XCTAssertNil(StubURLProtocol.requests.last?.1.query)
        XCTAssertNil(store.load(scope: scope)?.pendingBackgroundCapture)
        XCTAssertNil(manual.lastBackgroundReceipt)

        var missingSnapshot = committed
        missingSnapshot.snapshotAvailable = false
        for mismatch in [missingSnapshot, read(capture, publisher: "other"), read(capture, generation: 2),
                         read(capture, calendar: "home"), read(capture, consent: 2), read(capture, complete: false),
                         read(newer)] {
            XCTAssertTrue(store.save(interrupted, scope: scope))
            StubURLProtocol.prime([.success(status: 200, body: try encoder.encode(mismatch))])
            await foreground.refresh(client: client, expectedOwnerID: owner, publishIfEnabled: false)
            XCTAssertEqual(StubURLProtocol.attempts, ["GET"])
            XCTAssertNil(store.load(scope: scope)?.pendingBackgroundCapture)
            XCTAssertNil(store.load(scope: scope)?.backgroundReceipt)
        }

        // Permission can be withdrawn while the verified GET is in flight.
        XCTAssertTrue(store.save(interrupted, scope: scope))
        StubURLProtocol.prime([.held(status: 200, body: try encoder.encode(committed))])
        let checking = Task { await foreground.refresh(client: client, expectedOwnerID: owner, publishIfEnabled: true) }
        try await waitForHeldCalendarRequest()
        source.access = .denied
        StubURLProtocol.releaseHeldResponse(path: path)
        await checking.value
        XCTAssertTrue(foreground.requiresPermissionReview)
        XCTAssertNil(store.load(scope: scope)?.backgroundReceipt)
        XCTAssertNil(store.load(scope: scope)?.pendingBackgroundCapture)
        XCTAssertEqual(StubURLProtocol.attempts, ["GET"])
    }

    @MainActor
    func testB3UncertainForegroundCheckPreservesIntentAndHonorsResetAndStop() async throws {
        let owner = "b3-pending-\(UUID().uuidString)"
        let scope = phoneCalendarScope(owner: owner)
        defer { UserDefaults.standard.removeObject(forKey: "assistant.phoneCalendarSharing.permissionPause.\(scope)") }
        let path = "/api/mobile/v1/calendars"
        let client = makeClient()
        let store = PhoneCalendarSharingMemoryRecordStore()
        let source = PhoneCalendarSharingFixtureSource()
        let coordinator = PhoneCalendarSharingCoordinator(source: source, recordStore: store)
        let initial = phoneCalendarState(owner: owner, generation: 1, enabled: true, calendars: [
            .init(id: "work", name: "Work", purpose: .commitments, timeZone: nil)
        ])
        let pending = "2026-10-22T18:00:00.000Z"
        let read = PhoneCalendarSharingRead(ownerId: owner, ownerEmail: "owner@example.test", timeZone: "UTC", state: initial)
        var record = PhoneCalendarSharingLocalRecord(publisherId: "publisher-1", generation: 1, pendingMutation: nil,
            pendingRevocation: nil, lastRead: read, lastState: initial, pendingBackgroundCapture: pending)
        XCTAssertTrue(store.save(record, scope: scope))
        var verified = read
        verified.snapshotAvailable = false
        let body = try JSONEncoder().encode(verified)

        // Network loss, an old server, and failed secure storage cannot establish or consume evidence.
        StubURLProtocol.prime([.failure(URLError(.notConnectedToInternet))])
        await coordinator.refresh(client: client, expectedOwnerID: owner, publishIfEnabled: true)
        XCTAssertEqual(store.load(scope: scope)?.pendingBackgroundCapture, pending)
        StubURLProtocol.prime([.success(status: 200, body: try JSONEncoder().encode(read))])
        await coordinator.refresh(client: client, expectedOwnerID: owner, publishIfEnabled: true)
        XCTAssertEqual(store.load(scope: scope)?.pendingBackgroundCapture, pending)
        store.failNextSave = true
        StubURLProtocol.prime([.success(status: 200, body: body)])
        await coordinator.refresh(client: client, expectedOwnerID: owner, publishIfEnabled: true)
        XCTAssertEqual(StubURLProtocol.attempts, ["GET"])
        XCTAssertEqual(store.load(scope: scope)?.pendingBackgroundCapture, pending)
        XCTAssertNil(store.load(scope: scope)?.backgroundReceipt)
        XCTAssertEqual(source.shareQueryCount, 0)

        // Neither a superseded intent nor a cancelled owner binding can be
        // retired by an earlier GET.
        for reset in [false, true] {
            StubURLProtocol.prime([.held(status: 200, body: body)])
            let task = Task { await coordinator.refresh(client: client, expectedOwnerID: owner, publishIfEnabled: true) }
            try await waitForHeldCalendarRequest()
            if reset {
                coordinator.cancelInFlightBinding()
            } else {
                record.pendingBackgroundCapture = "2026-10-22T18:10:00.000Z"
                XCTAssertTrue(store.save(record, scope: scope))
            }
            StubURLProtocol.releaseHeldResponse(path: path)
            await task.value
            XCTAssertEqual(store.load(scope: scope)?.pendingBackgroundCapture, record.pendingBackgroundCapture)
            XCTAssertNil(store.load(scope: scope)?.backgroundReceipt)
            XCTAssertEqual(source.shareQueryCount, 0)
        }
        XCTAssertFalse(coordinator.isOwnerVerified)
        StubURLProtocol.prime([.success(status: 200, body: try JSONEncoder().encode(read))])
        await coordinator.refresh(client: client, expectedOwnerID: owner, publishIfEnabled: false)
        StubURLProtocol.prime([.failure(URLError(.notConnectedToInternet))])
        await coordinator.disable(client: client, expectedOwnerID: owner)
        XCTAssertEqual(StubURLProtocol.attempts, ["DELETE"])
        XCTAssertNil(store.load(scope: scope)?.pendingBackgroundCapture)
        XCTAssertNotNil(store.load(scope: scope)?.pendingRevocation)
        XCTAssertNil(store.load(scope: scope)?.backgroundReceipt)
    }

    @MainActor
    func testB3BackgroundCalendarColdStartVerifiesBindingAndReadsBackLostReceipt() async throws {
        let owner = "b3-background-\(UUID().uuidString)"
        let path = "/api/mobile/v1/calendars"
        let now = try XCTUnwrap(ISO8601DateFormatter().date(from: "2026-10-22T18:00:00Z"))
        let freshCapture = "2026-10-22T18:00:00.000Z"
        let scope = phoneCalendarScope(owner: owner)
        defer { UserDefaults.standard.removeObject(forKey: "assistant.phoneCalendarSharing.permissionPause.\(scope)") }
        let installation = "synthetic-installation"
        let binding = PhoneCalendarBackgroundBinding(ownerID: owner, scope: scope, publisherID: "phone-a", generation: 1)
        let roster = [SharedPhoneCalendar(id: "work", name: "Work", purpose: .unspecified, timeZone: "UTC")]
        func read(publisher: String = "phone-a", capture: String? = nil, received: String? = nil,
                  available: Bool? = nil, complete: Bool = true) -> PhoneCalendarSharingRead {
            let state = PhoneCalendarSharingState(
                version: 1, ownerId: owner, publisherId: publisher, generation: 1, enabled: true,
                consentVersion: 1, calendars: roster, updatedAt: freshCapture, capturedAt: capture,
                receivedAt: received ?? capture, timeMin: "2026-10-15T00:00:00.000Z", timeMax: "2026-12-07T00:00:00.000Z",
                complete: complete, truncated: false, mutationId: nil
            )
            return .init(ownerId: owner, ownerEmail: "owner@example.test", timeZone: "UTC",
                         state: state, snapshotAvailable: available ?? (capture != nil))
        }

        let suite = "assistant.b3-background.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        defaults.set(true, forKey: "assistant.connection-configured")
        defaults.set("https://assistant.test", forKey: "assistant.server-url")
        defaults.set(try JSONEncoder().encode(binding), forKey: "assistant.phoneCalendarSharing.backgroundBinding")

        let store = PhoneCalendarSharingMemoryRecordStore()
        let initial = PhoneCalendarSharingLocalRecord(
            publisherId: binding.publisherID, generation: binding.generation,
            installationID: installation, pendingMutation: nil, pendingRevocation: nil,
            lastRead: read(), lastState: read().state
        )
        _ = store.save(initial, scope: scope)
        let source = PhoneCalendarSharingFixtureSource()
        var secureToken = ""
        var successors: [Date] = []
        let scheduler = PhoneCalendarBackgroundRefresh(
            hasPendingRequest: { false }, submit: { successors.append($0) }, cancelPendingRequest: {}, now: { now }
        )
        scheduler.register { _ in true }
        func newModel(token: String = "t", scheduler: PhoneCalendarBackgroundRefresh? = nil, elapsed: TimeInterval = 0) -> AppModel {
            AppModel(apiClient: makeClient(token: token), defaults: defaults, storeConnectionToken: { _ in },
                     scheduleLocalNotification: { _, _, _, _, _, _ in true }, registerNotificationHandlers: { _ in },
                     phoneCalendarSharing: PhoneCalendarSharingCoordinator(
                        source: source, recordStore: store, now: { now.addingTimeInterval(elapsed) }, installationID: installation
                     ), calendarBackgroundRefresh: scheduler, readCalendarBackgroundToken: { secureToken })
        }
        let model = newModel()
        XCTAssertNil(model.bootstrap, "Calendar background launch should not require a foreground bootstrap")
        StubURLProtocol.prime([])
        let locked = await model.runPhoneCalendarBackgroundRefresh(waitForProtectedStorage: {})
        XCTAssertFalse(locked)
        XCTAssertTrue(StubURLProtocol.requests.isEmpty)

        let encoder = JSONEncoder()
        StubURLProtocol.prime([], paths: [
            path: [.success(status: 200, body: try encoder.encode(read(publisher: "other-phone")))]
        ])
        let cold = newModel(token: "", scheduler: scheduler)
        let blockedPublisher = await cold.runPhoneCalendarBackgroundRefresh {
            XCTAssertTrue(successors.isEmpty)
            XCTAssertTrue(StubURLProtocol.requests.isEmpty)
            secureToken = "t"
        }
        XCTAssertFalse(blockedPublisher)
        XCTAssertEqual(successors, [now.addingTimeInterval(6 * 60 * 60)])
        XCTAssertEqual(StubURLProtocol.requests.map { $0.0 }, ["GET"])
        XCTAssertEqual(source.shareQueryCount, 0)

        store.isReadable = false
        StubURLProtocol.prime([], paths: [
            path: [.success(status: 200, body: try encoder.encode(read(publisher: "other-phone")))]
        ])
        let delayedRecord = await newModel(scheduler: scheduler).runPhoneCalendarBackgroundRefresh {
            XCTAssertEqual(successors.count, 1)
            XCTAssertTrue(StubURLProtocol.requests.isEmpty)
            store.isReadable = true
        }
        XCTAssertFalse(delayedRecord)
        XCTAssertEqual(successors.count, 2)
        XCTAssertEqual(StubURLProtocol.requests.map { $0.0 }, ["GET"])

        StubURLProtocol.prime([], paths: [
            path: [.success(status: 200, body: try encoder.encode(read(publisher: "other-phone")))]
        ])
        let wrongPublisher = await model.runPhoneCalendarBackgroundRefresh()
        XCTAssertFalse(wrongPublisher)
        XCTAssertNil(store.load(scope: scope)?.backgroundReceipt)
        XCTAssertEqual(StubURLProtocol.requests.map { $0.0 }, ["GET"])
        XCTAssertEqual(source.shareQueryCount, 0)

        let unconfirmed = try encoder.encode(read())
        let committed = try encoder.encode(read(capture: freshCapture))
        StubURLProtocol.prime([], paths: [
            path: [.success(status: 200, body: unconfirmed), .failure(URLError(.networkConnectionLost)),
                   .success(status: 200, body: committed)]
        ])
        let recovered = await model.runPhoneCalendarBackgroundRefresh()
        XCTAssertTrue(recovered)
        let recordData = try encoder.encode(XCTUnwrap(store.load(scope: scope)))
        let reopened = try JSONDecoder().decode(PhoneCalendarSharingLocalRecord.self, from: recordData)
        let receipt = try XCTUnwrap(reopened.backgroundReceipt)
        XCTAssertEqual(receipt.publisherID, binding.publisherID)
        XCTAssertEqual(receipt.generation, binding.generation)
        XCTAssertEqual(receipt.capturedAt, freshCapture)
        XCTAssertEqual(receipt.receivedAt, freshCapture)
        // Exercise recovery without a prior success marker.
        XCTAssertTrue(store.save(initial, scope: scope))
        XCTAssertEqual(StubURLProtocol.requests.map { $0.0 }, ["GET", "PUT", "GET"])
        XCTAssertTrue(StubURLProtocol.requests.filter { $0.0 == "GET" }.allSatisfy { $0.1.query == "verifySnapshot=1" })
        XCTAssertEqual(source.shareQueryCount, 1)
        XCTAssertNil(store.load(scope: scope)?.pendingBackgroundCapture)

        StubURLProtocol.prime([], paths: [
            path: [.success(status: 200, body: unconfirmed), .held(status: 200, body: Data())]
        ])
        defer { StubURLProtocol.releaseHeldResponse(path: path) }
        let attempt = Task { await model.runPhoneCalendarBackgroundRefresh() }
        try await waitForHeldCalendarRequest()
        attempt.cancel()
        StubURLProtocol.releaseHeldResponse(path: path)
        let expired = await attempt.value
        XCTAssertFalse(expired)
        XCTAssertNil(store.load(scope: scope)?.backgroundReceipt)
        XCTAssertEqual(store.load(scope: scope)?.pendingBackgroundCapture, freshCapture)
        XCTAssertEqual(StubURLProtocol.requests.map { $0.0 }, ["GET", "PUT"])

        // The normal six-hour successor crosses midnight. Recover only a
        // snapshot that was valid when received. The replacement PUT fails,
        // so no run below can claim that the calendar is fresh now.
        let interrupted = try XCTUnwrap(store.load(scope: scope))
        for (response, expected) in [
            (read(capture: freshCapture), true),
            (read(capture: freshCapture, available: false), false),
            (read(capture: freshCapture, complete: false), false),
            (read(capture: freshCapture, received: "2026-10-22T18:31:00Z"), false),
            (read(capture: freshCapture, received: "2026-10-23T00:01:00Z"), false),
            (read(capture: "2026-10-22T18:00:01.000Z"), false),
        ] {
            XCTAssertTrue(store.save(interrupted, scope: scope))
            let body = try encoder.encode(response)
            StubURLProtocol.prime([], paths: [
                path: [.success(status: 200, body: body), .failure(URLError(.networkConnectionLost)),
                       .success(status: 200, body: body)]
            ])
            let delayed = newModel(elapsed: 6 * 60 * 60)
            let refreshed = await delayed.runPhoneCalendarBackgroundRefresh()
            XCTAssertFalse(refreshed)
            XCTAssertEqual(StubURLProtocol.requests.map { $0.0 }, ["GET", "PUT", "GET"])
            let saved = try XCTUnwrap(store.load(scope: scope))
            XCTAssertEqual(saved.backgroundReceipt?.capturedAt, expected ? freshCapture : nil)
            XCTAssertEqual(saved.backgroundReceipt?.receivedAt, expected ? freshCapture : nil)
            XCTAssertEqual(saved.pendingBackgroundCapture, "2026-10-23T00:00:00.000Z")
        }
        XCTAssertTrue(store.save(interrupted, scope: scope))
        StubURLProtocol.prime([], paths: [path: [.success(status: 200, body: committed)]])
        let relaunched = newModel()
        let afterExpiration = await relaunched.runPhoneCalendarBackgroundRefresh()
        XCTAssertTrue(afterExpiration)
        XCTAssertEqual(store.load(scope: scope)?.backgroundReceipt?.receivedAt, freshCapture)
        XCTAssertEqual(StubURLProtocol.requests.map { $0.0 }, ["GET"])
        XCTAssertNil(store.load(scope: scope)?.pendingBackgroundCapture)

        let earlier = try encoder.encode(read(capture: "2026-10-22T17:59:59.999Z"))
        StubURLProtocol.prime([], paths: [
            path: [.success(status: 200, body: earlier), .failure(URLError(.networkConnectionLost)),
                   .success(status: 200, body: committed)]
        ])
        let advanced = await relaunched.runPhoneCalendarBackgroundRefresh()
        XCTAssertTrue(advanced)
        XCTAssertEqual(StubURLProtocol.requests.map { $0.0 }, ["GET", "PUT", "GET"])
        XCTAssertNil(store.load(scope: scope)?.pendingBackgroundCapture)

        // The intent just reconciled is gone. A new run cannot claim the
        // same capture again, including across offsets or after clock rollback.
        for existing in [freshCapture, "2026-10-22T11:00:00-07:00", "2026-10-22T18:00:00.001Z"] {
            let previous = try encoder.encode(read(capture: existing))
            StubURLProtocol.prime([], paths: [
                path: [.success(status: 200, body: previous), .failure(URLError(.networkConnectionLost)),
                       .success(status: 200, body: committed)]
            ])
            let repeated = await relaunched.runPhoneCalendarBackgroundRefresh()
            XCTAssertFalse(repeated, existing)
            XCTAssertNil(store.load(scope: scope)?.pendingBackgroundCapture, existing)
            XCTAssertEqual(StubURLProtocol.requests.map { $0.0 }, ["GET"], existing)
        }

        relaunched.setPhoneCalendarBackgroundRefresh(false)
        let optedOut = await newModel().runPhoneCalendarBackgroundRefresh()
        XCTAssertFalse(optedOut)
        XCTAssertEqual(StubURLProtocol.requests.map { $0.0 }, ["GET"])

        defaults.set(try encoder.encode(binding), forKey: "assistant.phoneCalendarSharing.backgroundBinding")
        StubURLProtocol.prime([])
        secureToken = ""
        let withdrawnModel = newModel(token: "", scheduler: scheduler)
        let withdrawn = await withdrawnModel.runPhoneCalendarBackgroundRefresh {
            withdrawnModel.setPhoneCalendarBackgroundRefresh(false)
            secureToken = "t"
        }
        XCTAssertFalse(withdrawn)
        XCTAssertEqual(successors.count, 2)
        XCTAssertTrue(StubURLProtocol.requests.isEmpty)

        defaults.set(try encoder.encode(binding), forKey: "assistant.phoneCalendarSharing.backgroundBinding")
        secureToken = ""
        let expiringModel = newModel(token: "", scheduler: scheduler)
        let expiring = Task {
            await expiringModel.runPhoneCalendarBackgroundRefresh {
                secureToken = "t"
                withUnsafeCurrentTask { $0?.cancel() }
            }
        }
        let expiredDuringWait = await expiring.value
        XCTAssertFalse(expiredDuringWait)
        XCTAssertEqual(successors.count, 2)
        XCTAssertTrue(StubURLProtocol.requests.isEmpty)

        source.access = .denied
        let denied = await newModel(scheduler: scheduler).runPhoneCalendarBackgroundRefresh(waitForProtectedStorage: {})
        XCTAssertFalse(denied)
        XCTAssertEqual(successors.count, 2)
        XCTAssertTrue(StubURLProtocol.requests.isEmpty)
    }

    @MainActor
    func testB3BackgroundCalendarSchedulerRegistersOnceAndIgnoresLateCompletion() async throws {
        let now = Date(timeIntervalSince1970: 1_000)
        func waitUntil(_ condition: () -> Bool) async throws {
            let deadline = ContinuousClock.now + .seconds(2)
            while !condition() && ContinuousClock.now < deadline {
                try await Task.sleep(for: .milliseconds(5))
            }
            XCTAssertTrue(condition())
        }

        var pending = false
        var pendingChecks = 0
        var submissions: [Date] = []
        var cancellations = 0
        let scheduler = PhoneCalendarBackgroundRefresh(
            hasPendingRequest: { pendingChecks += 1; return pending }, submit: { submissions.append($0); pending = true },
            cancelPendingRequest: { cancellations += 1; pending = false }, now: { now }
        )
        var identifiers: [String] = []
        scheduler.register { identifiers.append($0); return true }
        scheduler.register { identifiers.append($0); return true }
        XCTAssertEqual(identifiers, [PhoneCalendarBackgroundRefresh.identifier])
        scheduler.scheduleIfNeeded { false }
        scheduler.scheduleIfNeeded { true }
        scheduler.scheduleIfNeeded { true }
        try await waitUntil { submissions.count == 1 }
        XCTAssertEqual(submissions, [now.addingTimeInterval(21_600)])
        scheduler.scheduleIfNeeded { true }
        try await waitUntil { pendingChecks == 2 }
        XCTAssertEqual(submissions.count, 1)

        var release: CheckedContinuation<Bool, Never>?
        scheduler.run = {
            scheduler.scheduleSuccessor()
            return await withCheckedContinuation { release = $0 }
        }
        var expired: (@Sendable () -> Void)?
        var completions: [Bool] = []
        scheduler.handle(setExpirationHandler: { expired = $0 }, complete: { completions.append($0) })
        try await waitUntil { release != nil }
        XCTAssertEqual(submissions.count, 2)
        let expire = try XCTUnwrap(expired)
        expire()
        try await waitUntil { completions == [false] }
        let lateResult = try XCTUnwrap(release)
        lateResult.resume(returning: true)
        await Task.yield()
        XCTAssertEqual(completions, [false])
        scheduler.cancel()
        XCTAssertEqual(cancellations, 1)
    }
}
