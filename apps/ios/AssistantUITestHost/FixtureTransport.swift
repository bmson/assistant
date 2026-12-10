#if DEBUG && ASSISTANT_UI_TEST_FIXTURES
import Foundation
import EventKit

/// In-memory responses for explicit synthetic fixture routes. No request is forwarded.
final class FixtureTransport: URLProtocol, @unchecked Sendable {
    final class State: @unchecked Sendable {
        private let lock = NSLock()
        private var data: Data?
        private var noticing: Data?
        private var count = 0
        private var householdCalendar = false
        private var choices: [String: String] = [:]
        private var revision: String?
        private var sharingScenario = false
        private var sharingReads = 0
        private var rotaScenario = false
        private var rotaReads = 0
        private var schoolScenario = false
        private var schoolRevision: String?
        private var schoolSettings: [String: Any]?
        private let schoolAuthority = "fixture-school-authorization"
        private let schoolChildId = "fixture-child"
        private let calendarRoot = "/api/mobile/v1/connections/google-calendar"
        private let connectionId = "12345678-1234-4123-8123-123456789012"

        private let detailSources = [
            (id: "family", name: "Family", purpose: "household", title: "Family appointment"),
            (id: "school", name: "Oak School", purpose: "school", title: "Science fair"),
            (id: "activity", name: "Community club", purpose: "activity", title: "Practice"),
            (id: "holidays", name: "Holiday calendar", purpose: "holidays", title: "Local holiday")
        ]

        func install(_ value: Data, householdCalendar: Bool, schoolRhythm: Bool, householdRota: Bool, householdSharing: Bool, noticing: Data?) {
            lock.withLock {
                data = value
                self.householdCalendar = householdCalendar
                self.noticing = noticing
                sharingScenario = householdSharing
                sharingReads = 0
                rotaScenario = householdRota
                schoolScenario = schoolRhythm
                if householdSharing {
                    choices = ["family": "household", "work": "work_free_busy", "other": "ignore"]
                    revision = UUID().uuidString.lowercased()
                }
                if householdRota {
                    choices = ["family": "household", "work": "work_free_busy", "other": "ignore", "school": "school"]
                    revision = UUID().uuidString.lowercased()
                }
                if schoolRhythm {
                    choices = ["family": "household", "school": "school", "work": "work_free_busy",
                               "activity": "ignore", "holidays": "ignore", "other": "ignore"]
                    revision = UUID().uuidString.lowercased()
                    schoolRevision = UUID().uuidString.lowercased()
                    schoolSettings = [
                        "schoolName": "Oak School", "calendarId": "school", "placeId": NSNull(),
                        "timeZone": "America/Los_Angeles", "weekdays": [1, 2, 3, 4, 5],
                        "careStart": "08:00", "dismissal": "15:00", "careEnd": "17:00",
                        "adjustments": [["date": "2026-11-24", "kind": "early-dismissal", "dismissal": "12:30"]]
                    ]
                }
            }
        }

        func response(for request: URLRequest) -> Data? {
            lock.withLock {
                if let url = request.url, url.scheme == "https", url.host == "fixture.invalid" {
                    if request.httpMethod == "GET", url.path == "/api/mobile/v1/overview", url.query == nil {
                        return data
                    }
                    if request.httpMethod == "GET", url.path == "/api/mobile/v1/proactive-health",
                       url.query == nil, let noticing {
                        return noticing
                    }
                    if request.httpMethod == "GET", url.path == "/api/mobile/v1/settings/quiet-hours",
                       url.query == nil, noticing != nil {
                        return Data("""
                        {"timezone":"America/Los_Angeles","quietStartMin":null,"quietEndMin":null}
                        """.utf8)
                    }
                    if householdCalendar, let response = householdResponse(for: request, url: url) {
                        return response
                    }
                }
                count = min(count + 1, 999)
                return nil
            }
        }

        private func householdResponse(for request: URLRequest, url: URL) -> Data? {
            if url.path == calendarRoot + "/household",
               !["2", "4"].contains(request.value(forHTTPHeaderField: "x-assistant-household-calendar-version") ?? "") { return nil }
            switch (request.httpMethod, url.path) {
            case ("GET", "/api/mobile/v1/bootstrap"):
                return Data("""
                {"generatedAt":"2026-11-19T08:00:00Z","identity":{"id":"synthetic-owner","name":"Assistant"},
                 "shell":{"dashboard":{"pendingApprovals":1,"needsAttention":0,"presence":"idle"},
                 "memoryHealth":{"totalUsable":0,"notYetOrganized":0,"awaitingReview":0,"ownerConfirmed":0}},
                 "conversation":{"conversation":{"id":"synthetic-main","isPrimary":true},"agentName":"Assistant",
                 "agentTimezone":"America/Los_Angeles","messages":[],"models":[],"canArchive":false}}
                """.utf8)
            case ("GET", calendarRoot):
                return try? JSONEncoder().encode(GoogleCalendarStatus(
                    configured: true, state: "connected",
                    account: .init(subject: "synthetic-personal", email: "personal@example.test"),
                    capabilities: .init(calendarRead: true), flow: nil, connectionId: connectionId
                ))
            case ("GET", calendarRoot + "/household") where url.query == "sharing=1":
                return householdSharing()
            case ("GET", calendarRoot + "/household") where url.query == nil:
                return householdSetup()
            case ("GET", calendarRoot + "/household") where rotaScenario && url.query?.hasPrefix("onCall=1&") == true:
                guard choices["rota"] == "on_call" else { return Data(#"{"state":"off"}"#.utf8) }
                rotaReads += 1
                if rotaReads == 1 { return Data(#"{"state":"unsupported"}"#.utf8) }
                let query = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems
                guard let timeMin = query?.first(where: { $0.name == "timeMin" })?.value,
                      let timeMax = query?.first(where: { $0.name == "timeMax" })?.value,
                      let start = try? Date.ISO8601FormatStyle().parse(timeMin), let revision else { return nil }
                return try? JSONSerialization.data(withJSONObject: [
                    "state": "ready", "calendarId": "rota", "revision": revision, "timeZone": "America/Los_Angeles",
                    "window": ["timeMin": timeMin, "timeMax": timeMax],
                    "expiresAt": Date().addingTimeInterval(60).ISO8601Format(),
                    "shifts": [["occurrenceId": "rota-shift", "duty": "secondary",
                        "start": start.addingTimeInterval(36 * 3600).ISO8601Format(),
                        "end": start.addingTimeInterval(40 * 3600).ISO8601Format()]]
                ])
            case ("GET", calendarRoot + "/household"):
                if schoolScenario,
                   URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.contains(
                    .init(name: "schoolChildId", value: schoolChildId)
                   ) == true {
                    return schoolSetup()
                }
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
                      let object = try? JSONSerialization.jsonObject(with: body) as? [String: Any] else { return nil }
                if rotaScenario, let selected = object["onCallCalendarId"] {
                    guard object["connectionId"] as? String == connectionId,
                          object["revision"] as? String == revision,
                          selected is NSNull || selected as? String == "rota" else { return nil }
                    choices["rota"] = selected is NSNull ? "ignore" : "on_call"
                    let receipt = UUID().uuidString.lowercased()
                    revision = receipt
                    return try? JSONSerialization.data(withJSONObject: ["revision": receipt])
                }
                if schoolScenario, object["schoolChildId"] as? String == schoolChildId {
                    guard object["expectedRevision"] as? String == schoolRevision,
                          object["expectedAuthority"] as? String == schoolAuthority else { return nil }
                    if object["settings"] is NSNull {
                        schoolSettings = nil
                    } else {
                        guard let values = object["settings"] as? [String: Any],
                              values["schoolName"] as? String == "Oak School Annex",
                              values["calendarId"] as? String == "school",
                              values["dismissal"] as? String == "15:00",
                              values["timeZone"] as? String == "America/Los_Angeles",
                              (values["adjustments"] as? [[String: String]])?.first?["dismissal"] == "12:30" else { return nil }
                        schoolSettings = values
                    }
                    schoolRevision = UUID().uuidString.lowercased()
                    return schoolSetup()
                }
                guard object["connectionId"] as? String == connectionId,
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

        private func householdSharing() -> Data? {
            guard sharingScenario else { return Data("{}".utf8) }
            sharingReads += 1
            let off = ["state": "off"]
            let unavailable = ["state": "unavailable"]
            let status: [String: Any]
            switch sharingReads {
            case 1:
                status = [
                    "state": "busy", "calendar": "School runs",
                    "agenda": ["state": "titles", "calendar": "Weekend plans"], "briefing": off,
                ]
            case 2: status = ["state": "busy", "calendar": "School runs", "agenda": off, "briefing": off]
            case 3: status = unavailable
            default: status = ["state": "off", "agenda": off, "briefing": off]
            }
            return try? JSONSerialization.data(withJSONObject: ["participantSharing": status])
        }

        private func householdSetup() -> Data? {
            var sources = detailSources.map { ($0.id, $0.name, true) } + [
                ("work", "Work", false), ("other", "Other", false)
            ]
            if rotaScenario { sources += [("rota", "Duty rota", true), ("rota-copy", "Duty rota", false)] }
            let calendars: [[String: Any]] = sources.map { id, name, details in
                ["id": id, "name": name, "canShowDetails": details, "canShowBusy": true,
                 "canSelectOnCall": rotaScenario && id == "rota",
                 "purpose": choices[id] as Any? ?? NSNull()]
            }
            var setup: [String: Any] = [
                "state": "ready", "connectionId": connectionId, "revision": revision as Any? ?? NSNull(),
                "remaining": sources.count - choices.count, "calendars": calendars,
                "extendedPurposesAvailable": true,
                "householdRoles": schoolScenario ? [["contactId": schoolChildId, "name": "Fixture Child", "role": "child"]] : []
            ]
            if rotaScenario {
                setup["accountEmail"] = "personal@example.test"
                setup["onCallAvailable"] = true
                if choices["rota"] == "on_call" {
                    setup["onCall"] = ["id": "rota", "name": "Duty rota", "needsConfirmation": false]
                }
            }
            return try? JSONSerialization.data(withJSONObject: setup)
        }
        private func schoolSetup() -> Data? {
            try? JSONSerialization.data(withJSONObject: [
                "revision": schoolRevision as Any? ?? NSNull(),
                "authorityRevision": schoolAuthority,
                "settings": schoolSettings as Any? ?? NSNull(),
                "eligible": true, "active": schoolSettings != nil,
                "places": [], "sources": [["id": "school", "name": "Oak School"]]
            ])
        }

        var violations: Int { lock.lock(); defer { lock.unlock() }; return count }
    }
    static let state = State()
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        guard let data = Self.state.response(for: request), data.count <= 65_536,
              let url = request.url,
              let response = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil,
                  headerFields: ["Content-Type": "application/json"]) else {
            client?.urlProtocol(self, didFailWithError: URLError(.resourceUnavailable)); return
        }
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: data)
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
    let access: PhoneCalendarAccess = .denied
    func requestAccess() async throws -> Bool { false }
    func calendars() -> [PhoneCalendar] { [] }
    func events(in interval: DateInterval, calendarIDs: Set<String>) -> [PhoneCalendarEvent] { [] }
}

@MainActor
final class FixtureCalendarRecords: PhoneCalendarSharingRecordStore {
    func load(scope: String) -> PhoneCalendarSharingLocalRecord? { nil }
    func save(_ record: PhoneCalendarSharingLocalRecord, scope: String) -> Bool { false }
}
#else
#error("Fixture transport must only compile in the isolated Debug fixture host")
#endif
