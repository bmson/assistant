#if DEBUG && ASSISTANT_UI_TEST_FIXTURES
import Foundation
import EventKit

/// In-memory responses for explicit synthetic fixture routes. No request is forwarded.
final class FixtureTransport: URLProtocol, @unchecked Sendable {
    struct Reply {
        let data: Data
        let statusCode: Int

        init(_ data: Data, statusCode: Int = 200) {
            self.data = data
            self.statusCode = statusCode
        }
    }

    final class State: @unchecked Sendable {
        private let lock = NSLock()
        private var data: Data?
        private var noticing: Data?
        private var count = 0
        private var dailyCapScenario = false
        private var savedDailyAlertCap: Int?
        private var rejectedDailyAlertCap = false
        private var dailyCapReads = 0
        private var householdCalendar = false
        private var choices: [String: String] = [:]
        private var revision: String?
        private let calendarRoot = "/api/mobile/v1/connections/google-calendar"
        private let connectionId = "12345678-1234-4123-8123-123456789012"

        private let detailSources = [
            (id: "family", name: "Family", purpose: "household", title: "Family appointment"),
            (id: "school", name: "Oak School", purpose: "school", title: "Science fair"),
            (id: "activity", name: "Community club", purpose: "activity", title: "Practice"),
            (id: "holidays", name: "Holiday calendar", purpose: "holidays", title: "Local holiday")
        ]

        func install(_ value: Data, householdCalendar: Bool, noticing: Data?, dailyCapScenario: Bool) {
            lock.withLock {
                data = value
                self.householdCalendar = householdCalendar
                self.noticing = noticing
                self.dailyCapScenario = dailyCapScenario
                savedDailyAlertCap = dailyCapScenario ? 0 : nil
                rejectedDailyAlertCap = false
                dailyCapReads = 0
            }
        }

        func response(for request: URLRequest) -> Reply? {
            lock.withLock {
                if let url = request.url, url.scheme == "https", url.host == "fixture.invalid" {
                    if request.httpMethod == "GET", url.path == "/api/mobile/v1/overview", url.query == nil {
                        return data.map { Reply($0) }
                    }
                    if request.httpMethod == "GET", url.path == "/api/mobile/v1/proactive-health",
                       url.query == nil, let noticing {
                        return Reply(noticing)
                    }
                    if request.httpMethod == "GET", url.path == "/api/mobile/v1/settings/quiet-hours",
                       url.query == nil, noticing != nil {
                        return Reply(Data("""
                        {"timezone":"America/Los_Angeles","quietStartMin":null,"quietEndMin":null}
                        """.utf8))
                    }
                    if noticing != nil, url.path == "/api/mobile/v1/settings/daily-alert-limit",
                       url.query == nil, let reply = dailyCapResponse(for: request) {
                        return reply
                    }
                    if dailyCapScenario, request.httpMethod == "GET", url.path == "/api/mobile/v1/bootstrap",
                       url.query == nil, request.value(forHTTPHeaderField: "Authorization") == "Bearer synthetic-only" {
                        return Reply(bootstrapResponse())
                    }
                    if householdCalendar, let response = householdResponse(for: request, url: url) {
                        return Reply(response)
                    }
                }
                count = min(count + 1, 999)
                return nil
            }
        }

        private func bootstrapResponse() -> Data {
            Data("""
                {"generatedAt":"2026-11-19T08:00:00Z","identity":{"id":"synthetic-owner","name":"Assistant"},
                 "shell":{"dashboard":{"pendingApprovals":1,"needsAttention":0,"presence":"idle"},
                 "memoryHealth":{"totalUsable":0,"notYetOrganized":0,"awaitingReview":0,"ownerConfirmed":0}},
                 "conversation":{"conversation":{"id":"synthetic-main","isPrimary":true},"agentName":"Assistant",
                 "agentTimezone":"America/Los_Angeles","messages":[],"models":[],"canArchive":false}}
                """.utf8)
        }

        private func dailyCapResponse(for request: URLRequest) -> Reply? {
            guard request.value(forHTTPHeaderField: "Authorization") == "Bearer synthetic-only" else {
                return nil
            }
            switch request.httpMethod {
            case "GET":
                dailyCapReads += 1
            case "PATCH" where dailyCapScenario:
                guard let body = request.httpBody ?? request.httpBodyStream.map(readBody),
                      let object = try? JSONSerialization.jsonObject(with: body) as? [String: Any],
                      object.count == 1, let submitted = object["ambientDailyCap"] else { return nil }
                if submitted as? Int == 4, savedDailyAlertCap == 0 {
                    if !rejectedDailyAlertCap {
                        rejectedDailyAlertCap = true
                        return Reply(Data(#"{"error":"Synthetic rejection"}"#.utf8), statusCode: 409)
                    }
                    savedDailyAlertCap = 4
                } else if submitted is NSNull, savedDailyAlertCap == 4 {
                    savedDailyAlertCap = nil
                } else {
                    return nil
                }
            default:
                return nil
            }
            let value = savedDailyAlertCap.map(String.init) ?? "null"
            return Reply(Data("""
            {"timezone":"America/Los_Angeles","ambientDailyCap":\(value)}
            """.utf8))
        }

        var dailyAlertCapReads: Int { lock.withLock { dailyCapReads } }

        private func householdResponse(for request: URLRequest, url: URL) -> Data? {
            if url.path == calendarRoot + "/household",
               !["2", "4"].contains(request.value(forHTTPHeaderField: "x-assistant-household-calendar-version") ?? "") { return nil }
            switch (request.httpMethod, url.path) {
            case ("GET", "/api/mobile/v1/bootstrap"):
                return bootstrapResponse()
            case ("GET", calendarRoot):
                return try? JSONEncoder().encode(GoogleCalendarStatus(
                    configured: true, state: "connected",
                    account: .init(subject: "synthetic-personal", email: "personal@example.test"),
                    capabilities: .init(calendarRead: true), flow: nil, connectionId: connectionId
                ))
            case ("GET", calendarRoot + "/household") where url.query == nil:
                return householdSetup()
            case ("GET", calendarRoot + "/household"):
                guard choices["family"] == "household", choices["work"] == "work_free_busy" else { return nil }
                let details = detailSources.filter { choices[$0.id] == $0.purpose }.map { source in
                    ["id": source.id, "title": source.title, "calendar": source.name, "allDay": false,
                     "start": "2026-11-19T18:00:00.000Z", "end": "2026-11-19T19:00:00.000Z"] as [String: Any]
                }
                let busy: [String: Any] = [
                    "id": "busy", "title": "Busy", "calendar": "Work", "allDay": false,
                    "start": "2026-11-19T20:00:00.000Z", "end": "2026-11-19T21:00:00.000Z"
                ]
                return try? JSONSerialization.data(withJSONObject: ["complete": true, "rows": details + [busy]])
            case ("PUT", calendarRoot + "/household"):
                guard let body = request.httpBody ?? request.httpBodyStream.map(readBody),
                      let object = try? JSONSerialization.jsonObject(with: body) as? [String: Any],
                      object["connectionId"] as? String == connectionId,
                      object["revision"] as? String == revision,
                      let rows = object["choices"] as? [[String: String]] else { return nil }
                var next: [String: String] = [:]
                for row in rows {
                    guard let id = row["id"], let purpose = row["purpose"], next[id] == nil else { return nil }
                    next[id] = purpose
                }
                let allowed = Dictionary(uniqueKeysWithValues: detailSources.map { ($0.id, $0.purpose) })
                guard next["family"] == "household", next["work"] == "work_free_busy", next["other"] == "ignore",
                      next.allSatisfy({ id, purpose in
                          id == "work" || id == "other" ||
                              (allowed[id] != nil && (purpose == allowed[id] || purpose == "ignore"))
                      }) else { return nil }
                choices = next
                revision = UUID().uuidString.lowercased()
                return householdSetup()
            default: return nil
            }
        }

        private func readBody(_ stream: InputStream) -> Data {
            stream.open()
            defer { stream.close() }
            var body = Data()
            var buffer = [UInt8](repeating: 0, count: 1024)
            while body.count < 4096 {
                let count = stream.read(&buffer, maxLength: buffer.count)
                if count <= 0 { break }
                body.append(contentsOf: buffer.prefix(count))
            }
            return body
        }

        private func householdSetup() -> Data? {
            let sources = detailSources.map { ($0.id, $0.name, true) } + [
                ("work", "Work", false), ("other", "Other", false)
            ]
            let calendars = sources.map { id, name, details in
                ["id": id, "name": name, "canShowDetails": details, "canShowBusy": true,
                 "purpose": choices[id] as Any? ?? NSNull()]
            }
            return try? JSONSerialization.data(withJSONObject: [
                "state": "ready", "connectionId": connectionId, "revision": revision as Any? ?? NSNull(),
                "remaining": sources.count - choices.count, "calendars": calendars,
                "extendedPurposesAvailable": true
            ])
        }
        var violations: Int { lock.lock(); defer { lock.unlock() }; return count }
    }
    static let state = State()
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        guard let reply = Self.state.response(for: request), reply.data.count <= 65_536,
              let url = request.url,
              let response = HTTPURLResponse(url: url, statusCode: reply.statusCode, httpVersion: nil,
                  headerFields: ["Content-Type": "application/json"]) else {
            client?.urlProtocol(self, didFailWithError: URLError(.resourceUnavailable)); return
        }
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: reply.data)
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}

@MainActor
struct FixtureSystemSurfaces: AppSystemSurfaces {
    func ensure(agentName: String, thought: AssistantThought, detail: String, pendingCount: Int) async {}
    func start(agentName: String, thought: AssistantThought, detail: String, pendingCount: Int) async {}
    func update(thought: AssistantThought, detail: String, pendingCount: Int) async {}
    func needsAttention(agentName: String, detail: String, pendingCount: Int) async {}
    func finish(thought: AssistantThought, detail: String, succeeded: Bool) async {}
    func dismiss() async {}
    func updateBadge(_ count: Int) async {}
}

@MainActor
struct FixtureCalendarSource: PhoneCalendarSource {
    var access: PhoneCalendarAccess = .denied
    var roster: [PhoneCalendar] = []
    func requestAccess() async throws -> Bool { access == .fullAccess }
    func calendars() -> [PhoneCalendar] { roster }
    func events(in interval: DateInterval, calendarIDs: Set<String>) -> [PhoneCalendarEvent] { [] }

    func shareEvents(in interval: DateInterval, calendarIDs: Set<String>, verifiedOwnerEmail: String) -> [PhoneCalendarShareEvent] {
        let start = Date().addingTimeInterval(3_600)
        guard interval.contains(start) else { return [] }
        return roster.filter { calendarIDs.contains($0.id) }.map { calendar in
            .init(eventId: "fixture-\(calendar.id)", calendarId: calendar.id, providerExternalIdentifier: nil,
                  status: "confirmed", calendarTimeZone: "UTC", ownerParticipant: nil, originalStartTime: nil,
                  summary: "Synthetic appointment", location: "", start: start,
                  end: start.addingTimeInterval(1_800), allDay: false, blocksTime: true)
        }
    }
}

@MainActor
final class FixtureCalendarRecords: PhoneCalendarSharingRecordStore {
    private var records: [String: PhoneCalendarSharingLocalRecord] = [:]
    func load(scope: String) -> PhoneCalendarSharingLocalRecord? { records[scope] }
    func save(_ record: PhoneCalendarSharingLocalRecord, scope: String) -> Bool {
        records[scope] = record
        return true
    }
}

final class FixtureNoRedirects: NSObject, URLSessionTaskDelegate {
    func urlSession(
        _ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void
    ) {
        completionHandler(nil)
    }
}
#else
#error("Fixture transport must only compile in the isolated Debug fixture host")
#endif
