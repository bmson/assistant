#if DEBUG && ASSISTANT_UI_TEST_FIXTURES
import Foundation
import EventKit

/// Every supported route is inert. Unknown requests are blocked before the network.
final class FixtureTransport: URLProtocol, @unchecked Sendable {
    struct Reply {
        var status = 200
        let body: Data
        var headers = ["Content-Type": "application/json"]
    }

    final class State: @unchecked Sendable {
        private let lock = NSLock()
        private var data: Data?
        private var email: EmailIntakeFixture?
        private var invoice: InvoiceSnoozeFixture?
        private var morningCommitment: MorningCommitmentFixture?
        private var noticing: Data?
        private var derivedHealth = false
        private var healthEnabled = false
        private var healthOperation: String?
        private var healthRevision: String?
        private var healthLatest: [String: Any]?
        private let healthPath = "/api/mobile/v1/derived-health"
        private let healthScope = String(repeating: "a", count: 64)
        private var count = 0
        private var dailyCapScenario = false
        private var savedDailyAlertCap: Int?
        private var rejectedDailyAlertCap = false
        private var dailyCapReads = 0
        private var commitments: Data?
        private var afterUpdate: Data?

        func installCommitments(open: Data, afterUpdate: Data) {
            lock.lock(); defer { lock.unlock() }
            commitments = open
            self.afterUpdate = afterUpdate
        }

        func applyAppointmentUpdate() {
            lock.lock(); defer { lock.unlock() }
            commitments = afterUpdate
        }
        private var householdCalendar = false
        private var phoneHealth = false
        private var savedCardClock = false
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

        func install(_ value: Data, householdCalendar: Bool, schoolRhythm: Bool, householdRota: Bool, householdSharing: Bool, phoneHealth: Bool = false, noticing: Data?, dailyCapScenario: Bool, derivedHealth: Bool = false, savedCardClock: Bool = false) {
            lock.withLock {
                data = value
                self.householdCalendar = householdCalendar
                self.phoneHealth = phoneHealth
                self.noticing = noticing
                self.derivedHealth = derivedHealth
                self.savedCardClock = savedCardClock
                sharingScenario = householdSharing
                sharingReads = 0
                rotaScenario = householdRota
                self.dailyCapScenario = dailyCapScenario
                savedDailyAlertCap = dailyCapScenario ? 0 : nil
                rejectedDailyAlertCap = false
                dailyCapReads = 0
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

        func installEmail(spoken: Bool, ambiguousRecipient: Bool, rewrite: Bool) {
            lock.lock(); defer { lock.unlock() }
            email = .init(spoken: spoken, ambiguousRecipient: ambiguousRecipient, rewrite: rewrite)
        }
        func installInvoice() { lock.withLock { invoice = InvoiceSnoozeFixture() } }
        func expireInvoice() { lock.withLock { invoice?.expired = true } }
        var invoiceReceipt: String { lock.withLock { invoice?.receiptLabel ?? "" } }
        func installMorningCommitment() { lock.withLock { morningCommitment = MorningCommitmentFixture() } }
        var morningCommitmentReceipt: String { lock.withLock { morningCommitment?.receiptLabel ?? "" } }

        func response(for request: URLRequest) -> Reply? {
            lock.withLock {
                if let url = request.url, url.scheme == "https", url.host == "fixture.invalid" {
                    if invoice != nil || morningCommitment != nil {
                        let body = request.httpBody ?? request.httpBodyStream.map(readBody)
                        let reply = invoice?.response(for: request, url: url, body: body, overview: data)
                            ?? morningCommitment?.response(for: request, url: url, body: body, overview: data)
                        if let reply { return reply }
                        count = min(count + 1, 999)
                        return nil
                    }
                    if let email, let reply = email.response(for: request, path: url.path) { return reply }
                    if request.httpMethod == "GET", url.path == "/api/mobile/v1/overview", url.query == nil {
                        return data.map { Reply(body: $0) }
                    }
                    if request.httpMethod == "GET", url.path == "/api/mobile/v1/proactive-health",
                       url.query == nil, let noticing {
                        return Reply(body: noticing)
                    }
                    if request.httpMethod == "GET", url.path == "/api/mobile/v1/settings/quiet-hours",
                       url.query == nil, noticing != nil {
                        return Reply(body: Data("""
                        {"timezone":"America/Los_Angeles","quietStartMin":null,"quietEndMin":null}
                        """.utf8))
                    }
                    if noticing != nil, url.path == "/api/mobile/v1/settings/daily-alert-limit",
                       url.query == nil, let reply = dailyCapResponse(for: request) {
                        return reply
                    }
                    if (dailyCapScenario || savedCardClock), request.httpMethod == "GET",
                       url.path == "/api/mobile/v1/bootstrap",
                       url.query == nil, request.value(forHTTPHeaderField: "Authorization") == "Bearer synthetic-only" {
                        return Reply(body: bootstrapResponse())
                    }
                    if request.httpMethod == "GET", url.path == "/api/mobile/v1/memory/commitments",
                       url.query == nil, let commitments {
                        return Reply(body: commitments)
                    }
                    if request.httpMethod == "GET", url.path == "/api/mobile/v1/bootstrap", url.query == nil,
                       phoneHealth, request.value(forHTTPHeaderField: "authorization") == "Bearer synthetic-only" {
                        return Reply(body: bootstrapResponse())
                    }
                    if phoneHealth, request.httpMethod == "GET", url.path == "/api/mobile/v1/workspace",
                       url.query == nil, request.value(forHTTPHeaderField: "authorization") == "Bearer synthetic-only" {
                        return Reply(body: syntheticWorkspace)
                    }
                    if derivedHealth,
                       request.value(forHTTPHeaderField: "Authorization") == "Bearer asd1_synthetic-g2-device" {
                        if url.path == healthPath, let response = healthResponse(request) { return Reply(body: response) }
                        if request.httpMethod == "GET", url.path == "/api/mobile/v1/bootstrap", url.query == nil {
                            return Reply(body: bootstrapResponse())
                        }
                    }
                    if householdCalendar, let response = householdResponse(for: request, url: url) {
                        return Reply(body: response)
                    }
                }
                count = min(count + 1, 999)
                return nil
            }
        }

        private var syntheticWorkspace: Data {
            Data("""
            {"generatedAt":"2026-11-19T08:00:00Z","chats":{"current":[],"archived":[]},
             "memory":{"health":{"totalUsable":0,"notYetOrganized":0,"awaitingReview":0,"ownerConfirmed":0},
                       "facts":[],"awaitingReview":[],"peopleCount":0},
             "skills":[],"settings":{"agent":{"name":"Assistant","timezone":"America/Los_Angeles","locale":"en-US","signature":""},
                                    "schedules":[],"policies":[],"goalAutomationCount":0},
             "costs":{"dailySpentUsd":0,"monthlySpentUsd":0,"heldUsd":0,"parkedTasks":0,
                      "bySource":[],"byModel":[],"held":[],"topTasks":[],"recent":[]},
             "anomalies":[],"improvements":[]}
            """.utf8)
        }

        private func healthResponse(_ request: URLRequest) -> Data? {
            if request.httpMethod == "GET" {
                let controls: [[String: Any]] = ["sleepWake", "steps", "workouts"].map { kind in
                    let isSteps = kind == "steps"
                    return ["kind": kind, "enabled": isSteps && healthEnabled,
                            "revision": isSteps ? (healthRevision as Any? ?? NSNull()) : NSNull(),
                            "operationId": isSteps ? (healthOperation as Any? ?? NSNull()) : NSNull(),
                            "latest": isSteps ? (healthLatest as Any? ?? NSNull()) : NSNull()]
                }
                return try? JSONSerialization.data(withJSONObject: [
                    "ownerId": "synthetic-owner", "scope": healthScope, "timeZone": "UTC",
                    "revision": healthRevision as Any? ?? NSNull(), "kinds": controls
                ])
            }
            guard let body = request.httpBody ?? request.httpBodyStream.map(readBody),
                  let fields = (try? JSONSerialization.jsonObject(with: body)) as? [String: Any],
                  fields["ownerId"] as? String == "synthetic-owner",
                  fields["scope"] as? String == healthScope,
                  fields["revision"] as? String == healthRevision else { return nil }
            if request.httpMethod == "POST", fields["kind"] as? String == "steps",
               let enabled = fields["enabled"] as? Bool, let operation = fields["operationId"] as? String {
                healthEnabled = enabled
                healthOperation = operation
                let revision = UUID().uuidString.lowercased()
                healthRevision = revision
                healthLatest = nil
                return try? JSONSerialization.data(withJSONObject: ["revision": revision, "operationId": operation])
            }
            if request.httpMethod == "PUT", healthEnabled,
               let date = fields["date"] as? String, let summary = fields["summary"] as? [String: Any],
               Set(summary.keys) == ["kind", "count"], summary["kind"] as? String == "steps", summary["count"] as? Int == 0 {
                healthLatest = ["date": date, "expiresAt": "2099-12-31T00:00:00.000Z", "summary": summary]
                return Data("{\"saved\":true}".utf8)
            }
            return nil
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
                        return Reply(status: 409, body: Data(#"{"error":"Synthetic rejection"}"#.utf8))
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
            return Reply(body: Data("""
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
            let coverage = ["state": "busy", "calendar": "Care rota"]
            let status: [String: Any]
            switch sharingReads {
            case 1:
                status = [
                    "state": "busy", "calendar": "School runs",
                    "agenda": ["state": "titles", "calendar": "Weekend plans"], "briefing": off,
                    "coverage": coverage,
                ]
            case 2:
                status = ["state": "busy", "calendar": "School runs", "agenda": off, "briefing": off, "coverage": coverage]
            case 3: status = unavailable
            default: status = ["state": "off", "agenda": off, "briefing": off, "coverage": off]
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
        var emailReceipt: String { lock.lock(); defer { lock.unlock() }; return email?.receipt ?? "" }
        var hasPendingEmail: Bool { lock.lock(); defer { lock.unlock() }; return email?.isPending == true }
    }
    static let state = State()
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        guard let reply = Self.state.response(for: request), reply.body.count <= 65_536,
              let url = request.url,
              let response = HTTPURLResponse(url: url, statusCode: reply.status, httpVersion: nil,
                  headerFields: reply.headers) else {
            client?.urlProtocol(self, didFailWithError: URLError(.resourceUnavailable)); return
        }
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: reply.body)
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}

private final class InvoiceSnoozeFixture {
    private let conversationID = "42420000-0000-4000-8000-000000000041"
    private let messageID = "42420000-0000-4000-8000-000000000042"
    private let cardID = "bill-due:" + String(repeating: "a", count: 64)
    private let deadline = "2026-11-01T09:30:00.000Z"
    private var operation: UUID?
    private var writes = 0
    private var status = "active"
    var expired = false

    var receiptLabel: String {
        "\(operation?.uuidString ?? "none")|\(writes)|\(status)"
    }

    func response(for request: URLRequest, url: URL, body: Data?, overview: Data?) -> FixtureTransport.Reply? {
        guard request.value(forHTTPHeaderField: "Authorization") == "Bearer synthetic-only" else { return nil }
        switch (request.httpMethod, url.path) {
        case ("GET", "/api/mobile/v1/bootstrap") where url.query == nil:
            return encode(BootstrapResponse(generatedAt: "2026-10-31T09:30:00Z",
                identity: .init(id: "synthetic-invoice-owner", name: "Assistant", avatarUrl: nil),
                shell: .init(dashboard: .init(pendingApprovals: 0, needsAttention: 0, presence: .idle),
                    memoryHealth: .init(totalUsable: 0, notYetOrganized: 0, awaitingReview: 0, ownerConfirmed: 0, lastOrganizedAt: nil)),
                conversation: conversation))
        case ("GET", "/api/mobile/v1/chats/" + conversationID) where url.query == nil:
            return encode(conversation)
        case ("GET", "/api/mobile/v1/overview") where url.query == nil:
            return overview.map { .init(body: $0) }
        case ("GET", "/api/mobile/v1/chat/delivery-notice"), ("POST", "/api/mobile/v1/chat/delivery-notice"):
            let query = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
            guard query.count == 3,
                  query.contains(.init(name: "conversationId", value: conversationID)),
                  query.contains(.init(name: "messageId", value: messageID)),
                  query.contains(.init(name: "cardId", value: cardID)) else { return nil }
            if request.httpMethod == "POST" {
                guard let body,
                      let choice = try? JSONSerialization.jsonObject(with: body) as? [String: Any],
                      choice.count == 3, choice["decision"] as? String == "snooze",
                      choice["expectedVersion"] as? Int == 0,
                      let raw = choice["operationId"] as? String, let id = UUID(uuidString: raw),
                      operation == nil || operation == id else { return nil }
                if operation == nil { writes += 1; operation = id }
            }
            let snoozed = operation != nil && !expired
            status = snoozed ? "snoozed" : "active"
            let body: [String: Any] = [
                "status": status, "version": operation == nil ? 0 : 1,
                "operationId": operation.map { $0.uuidString } as Any? ?? NSNull(),
                "snoozedUntil": operation.map { _ in deadline } as Any? ?? NSNull(),
                "canSnooze": !snoozed, "remainingMs": snoozed ? 750 : 0
            ]
            return (try? JSONSerialization.data(withJSONObject: body)).map { .init(body: $0) }
        default:
            return nil
        }
    }

    private var conversation: ConversationView {
        .init(conversation: .init(id: conversationID, title: "Synthetic invoices",
            modelOverride: nil, archivedAt: nil, isPrimary: true),
            agentName: "Assistant", agentTimezone: "America/Los_Angeles",
            messages: [ChatMessage(id: messageID, role: .assistant, parts: [
                .init(type: "data-card", data: .object([
                    "kind": .string("proactive-alert"), "id": .string(cardID), "category": .string("email"),
                    "title": .string("Synthetic invoice 042"), "summary": .string("Fictional amount due."),
                    "urgencyLabel": .string("Bill due"), "timeZone": .string("UTC"),
                    "billSourceURL": .string("https://mail.google.com/mail/u/0/#all/synthetic-invoice")
                ]))
            ])], models: [], goalTitle: nil, canArchive: false, cursor: nil, asyncTurn: nil)
    }

    private func encode<T: Encodable>(_ value: T) -> FixtureTransport.Reply? {
        (try? JSONEncoder().encode(value)).map { .init(body: $0) }
    }
}

/// Mirrors the saved ordinary-row lifecycle proved by the server fixture. Every
/// read and decision must address the original briefing message and row.
private final class MorningCommitmentFixture {
    private enum Stage: String, Equatable { case active, snoozed, done }

    private let conversationID = "42420000-0000-4000-8000-000000000051"
    private let taskID = "42420000-0000-4000-8000-000000000052"
    private let commitmentID = "42420000-0000-4000-8000-000000000053"
    private let staleCommitmentID = "42420000-0000-4000-8000-000000000054"
    private let dueAt = "2037-05-03T19:00:00.000Z"
    private let expectedUpdatedAt = "2037-05-02T19:00:00.000Z"
    private let wakeAt = "2037-05-02T20:00:00.000Z"
    private let snoozeID = "42420000-0000-8000-8000-000000000055"
    private let doneID = "42420000-0000-8000-8000-000000000056"

    private var stage = Stage.active
    private var lastRead: Stage?
    private var reads = 0
    private var writes = 0
    private var messageID: String { "briefing:\(taskID)" }

    var receiptLabel: String {
        let operation = savedReceipt["operationId"] ?? "none"
        let timestamp = savedReceipt["snoozedUntil"] ?? savedReceipt["resolvedAt"] ?? "none"
        let readback = lastRead == stage ? "read" : "pending read"
        return "\(stage.rawValue)|\(reads)|\(writes)|\(operation)|\(timestamp)|\(readback)"
    }

    func response(for request: URLRequest, url: URL, body: Data?, overview: Data?) -> FixtureTransport.Reply? {
        guard request.value(forHTTPHeaderField: "Authorization") == "Bearer synthetic-only" else { return nil }
        switch (request.httpMethod, url.path) {
        case ("GET", "/api/mobile/v1/bootstrap") where url.query == nil:
            return encode(BootstrapResponse(generatedAt: expectedUpdatedAt,
                identity: .init(id: "synthetic-morning-owner", name: "Assistant", avatarUrl: nil),
                shell: .init(dashboard: .init(pendingApprovals: 0, needsAttention: 0, presence: .idle),
                    memoryHealth: .init(totalUsable: 0, notYetOrganized: 0, awaitingReview: 0, ownerConfirmed: 0, lastOrganizedAt: nil)),
                conversation: conversation))
        case ("GET", "/api/mobile/v1/chats/" + conversationID) where url.query == nil:
            return encode(conversation)
        case ("GET", "/api/mobile/v1/overview") where url.query == nil:
            return overview.map { .init(body: $0) }
        case ("GET", "/api/mobile/v1/chat/commitment-card"), ("POST", "/api/mobile/v1/chat/commitment-card"):
            let query = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
            guard query.count == 3,
                  query.contains(.init(name: "conversationId", value: conversationID)),
                  query.contains(.init(name: "messageId", value: messageID)),
                  let cardID = query.first(where: { $0.name == "cardId" })?.value else { return nil }
            if cardID == self.cardID(for: staleCommitmentID), request.httpMethod == "GET" {
                return encode(["status": "review"])
            }
            guard cardID == self.cardID(for: commitmentID) else { return nil }
            if request.httpMethod == "POST" {
                guard let body,
                      let choice = try? JSONDecoder().decode([String: String].self, from: body) else { return nil }
                switch stage {
                case .active where choice == ["action": "snooze"]: stage = .snoozed
                case .snoozed where choice.isEmpty: stage = .done
                default: return nil
                }
                writes += 1
            } else {
                reads += 1
                lastRead = stage
            }
            let state: [String: Any] = switch stage {
            case .active: ["status": "active", "canSnooze": true]
            case .snoozed: ["status": "snoozed", "canDone": true, "receipt": savedReceipt]
            case .done: ["status": "done", "receipt": savedReceipt]
            }
            return (try? JSONSerialization.data(withJSONObject: state)).map { .init(body: $0) }
        default:
            return nil
        }
    }

    private var savedReceipt: [String: String] {
        switch stage {
        case .active:
            return [:]
        case .snoozed:
            return ["id": commitmentID, "dueAt": dueAt, "expectedUpdatedAt": expectedUpdatedAt,
                    "operationId": snoozeID, "status": "snoozed", "snoozedUntil": wakeAt]
        case .done:
            return ["id": commitmentID, "dueAt": dueAt, "expectedUpdatedAt": "2037-05-02T19:00:00.001Z",
                    "operationId": doneID, "status": "resolved", "resolvedAt": "2037-05-02T19:00:00.002Z"]
        }
    }

    private func cardID(for id: String) -> String { "morning-commitment:\(id):2124990000000" }

    private func row(_ title: String, commitment: String) -> JSONValue {
        .object(["title": .string(title), "commitmentAction": .object([
            "cardId": .string(cardID(for: commitment)), "id": .string(commitment),
            "dueAt": .string(dueAt), "expectedUpdatedAt": .string(expectedUpdatedAt),
        ])])
    }

    private var conversation: ConversationView {
        let ordinaryRows: [JSONValue] = [
            row("Return the studio pass", commitment: commitmentID),
            .object(["title": .string("Bring the library map")]),
            row("Check the old rehearsal booking", commitment: staleCommitmentID),
        ]
        let briefing = ChatMessage(id: messageID, role: .assistant, parts: [
            .init(type: "data-card", data: .object([
                "kind": .string("briefing"), "id": .string("briefing-\(taskID)"),
                "sections": .array([.object([
                    "type": .string("attention"), "title": .string("Commitments to follow through"),
                    "items": .array(ordinaryRows),
                ])]),
            ])),
        ])
        return .init(conversation: .init(id: conversationID, title: "Synthetic Morning Briefing",
            modelOverride: nil, archivedAt: nil, isPrimary: true),
            agentName: "Assistant", agentTimezone: "America/Los_Angeles",
            messages: [briefing], models: [], goalTitle: nil, canArchive: false,
            cursor: nil, asyncTurn: nil)
    }

    private func encode<T: Encodable>(_ value: T) -> FixtureTransport.Reply? {
        (try? JSONEncoder().encode(value)).map { .init(body: $0) }
    }
}

private final class EmailIntakeFixture {
    private let spoken: Bool
    private let ambiguousRecipient: Bool
    private let rewrite: Bool
    private let original = "This is a test."
    private let proposal = "This is a quick check."
    private let conversation = "e022efd9-bead-4aaf-a0e7-e08d6ea98bb8"
    private let task = "4a20f4e5-4074-45a0-b559-4eac76b92d2a"
    private let approval = "86ec2149-c038-42d8-84e8-cafd39b47826"
    private let stamp = "2026-11-27T12:00:00Z"
    private let revision = String(repeating: "a", count: 64)
    private var confirmed: ConfirmedEmailBody?
    private var operationID: String?
    private var outcome: String?
    private var attemptedChat = 0

    init(spoken: Bool, ambiguousRecipient: Bool, rewrite: Bool) {
        self.spoken = spoken
        self.ambiguousRecipient = ambiguousRecipient
        self.rewrite = rewrite
    }

    var isPending: Bool { confirmed != nil && outcome == nil }

    var receipt: String {
        "Chat requests \(attemptedChat) · Email \(outcome ?? (confirmed == nil ? "unsubmitted" : "pending"))"
    }

    func response(for request: URLRequest, path: String) -> FixtureTransport.Reply? {
        let method = request.httpMethod
        switch (method, path) {
        case ("GET", "/api/mobile/v1/bootstrap"):
            return json(BootstrapResponse(generatedAt: stamp,
                identity: .init(id: "fixture-owner", name: "Assistant", avatarUrl: nil),
                shell: .init(dashboard: .init(pendingApprovals: 0, needsAttention: 0, presence: .idle),
                    memoryHealth: .init(totalUsable: 0, notYetOrganized: 0, awaitingReview: 0, ownerConfirmed: 0, lastOrganizedAt: nil)),
                conversation: .init(conversation: .init(id: conversation, title: "Synthetic email", modelOverride: nil, archivedAt: nil, isPrimary: true),
                    agentName: "Assistant", agentTimezone: "UTC", messages: [], models: [], goalTitle: nil, canArchive: false, cursor: nil, asyncTurn: nil)))
        case ("GET", "/api/mobile/v1/overview"):
            return overview()
        case ("POST", "/api/mobile/v1/chat"):
            attemptedChat += 1
            guard confirmed == nil, let fields = requestJSON(request),
                  fields["conversationId"] as? String == conversation,
                  fields["spoken"] as? Bool == spoken,
                  let operation = fields["clientOperationId"] as? String,
                  let email = fields["confirmedEmail"] as? [String: String],
                  let recipient = email["recipient"],
                  email["body"]?.utf8.elementsEqual(original.utf8) == true,
                  email["intent"] == (rewrite ? "rewrite" : nil) else { return nil }
            if ambiguousRecipient && recipient == "Robin" && attemptedChat == 1 {
                return .init(status: 422, body: Data(#"{"error":"Enter the email address for this recipient.","code":"email_recipient_needs_confirmation"}"#.utf8))
            }
            guard recipient == (ambiguousRecipient ? "robin@example.test" : "Robin") else { return nil }
            confirmed = .init(recipient: recipient, body: original, intent: rewrite ? .rewrite : nil)
            operationID = operation
            return .init(status: 200, body: Data("data: [DONE]\n\n".utf8), headers: [
                "Content-Type": "text/event-stream", "x-async-task": task, "x-conversation-id": conversation,
            ])
        case ("GET", "/api/mobile/v1/chat/status"):
            return updates()
        case ("POST", "/api/mobile/v1/approvals/" + approval):
            guard confirmed != nil, outcome == nil, let fields = requestJSON(request) else { return nil }
            if fields["decision"] as? String == "denied" {
                outcome = "denied"
            } else {
                guard fields["action"] as? String == "approve_email_body",
                      let choice = fields["payload"] as? [String: String],
                      choice == ["choice": "original", "revision": revision] ||
                          (rewrite && choice == ["choice": "rewrite", "revision": revision]) else { return nil }
                outcome = rewrite ? "approved \(choice["choice"] == "rewrite" ? proposal : original)" : "approved"
            }
            return json(["ok": JSONValue.bool(true), "taskId": .string(task), "toolCallId": .string("synthetic-call"), "approvalId": .string(approval)])
        case ("GET", "/api/mobile/v1/capabilities"):
            return .init(status: 404, body: Data("{}".utf8))
        default:
            return nil
        }
    }

    private func overview() -> FixtureTransport.Reply? {
        var pending: [PendingApproval] = []
        if let confirmed, outcome == nil {
            pending = [.init(approval: .init(id: approval, taskId: task, shortCode: "A12",
                summary: "Send the test email", payload: .object([:]), resolutionPayload: nil,
                status: "pending", requestedAt: stamp, resolvedAt: nil, resolvedVia: nil, expiresAt: "2099-01-01T00:00:00Z"),
                taskType: "chat_turn", taskTrust: "owner", toolName: "gmail.send", decision: .object([:]),
                emailReview: .init(to: ["robin@example.test"], subject: "Synthetic F4", body: confirmed.body,
                    attachmentNames: [], revision: revision, requiresChoice: true,
                    diff: rewrite ? .init(before: original, after: proposal, removed: "test", added: "quick check") : nil))]
        }
        return json(OverviewResponse(generatedAt: stamp, activity: .init(items: [], archivedCount: 0),
            goals: .init(items: [], archivedCount: 0), approvals: .init(pending: pending, resolved: []),
            documents: .init(documents: [], stats: .init(total: 0, ready: 0, pending: 0, chunks: 0), primaryConversationId: conversation)))
    }

    private func updates() -> FixtureTransport.Reply? {
        let parts: [MessagePart] = [.init(type: "approval", approvalId: approval, shortCode: "A12",
            summary: "Send the test email", status: outcome.map { $0 == "denied" ? "denied" : "approved" } ?? "pending")]
        let messages: [ChatMessage] = operationID.map { operation in
            [.init(id: "fixture-email-reply", role: .assistant, parts: parts,
                metadata: ["taskId": .string(task), "clientOperationId": .string(operation)])]
        } ?? []
        return json(ChatUpdates(taskStatus: outcome == nil ? "waiting_approval" : "done",
            messages: messages, refreshed: [], superseded: nil, nextCursor: nil, hasMore: false, activity: []))
    }

    private func json<T: Encodable>(_ body: T) -> FixtureTransport.Reply? {
        guard let data = try? JSONEncoder().encode(body) else { return nil }
        return .init(status: 200, body: data)
    }

    private func requestJSON(_ request: URLRequest) -> [String: Any]? {
        var data = request.httpBody ?? Data()
        if data.isEmpty, let stream = request.httpBodyStream {
            stream.open()
            defer { stream.close() }
            var buffer = [UInt8](repeating: 0, count: 4096)
            while data.count <= 32_768 {
                let count = stream.read(&buffer, maxLength: buffer.count)
                if count <= 0 { break }
                data.append(contentsOf: buffer.prefix(count))
            }
        }
        return (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
    }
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
