import Foundation

struct GoogleCalendarStatus: Codable, Equatable, Sendable {
    struct Account: Codable, Equatable, Sendable {
        let subject: String
        let email: String
    }
    struct Capabilities: Codable, Equatable, Sendable {
        let calendarRead: Bool
        // Absence means the server predates optional event creation.
        let calendarWrite: Bool?

        init(calendarRead: Bool, calendarWrite: Bool? = nil) {
            self.calendarRead = calendarRead
            self.calendarWrite = calendarWrite
        }
    }
    struct Flow: Codable, Equatable, Sendable {
        let id: String
        let outcome: String
        let expiresAt: String
    }
    let configured: Bool
    let state: String
    let account: Account?
    let capabilities: Capabilities
    let flow: Flow?
    let connectionId: String?

    init(configured: Bool, state: String, account: Account?, capabilities: Capabilities,
         flow: Flow?, connectionId: String? = nil) {
        self.configured = configured
        self.state = state
        self.account = account
        self.capabilities = capabilities
        self.flow = flow
        self.connectionId = connectionId
    }

    var canCreateEvents: Bool { isReady && capabilities.calendarWrite == true && hasConnectionIdentity }

    var canRequestEventCreation: Bool {
        isReady && capabilities.calendarWrite == false && hasConnectionIdentity
    }

    private var hasConnectionIdentity: Bool {
        connectionId?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
    }

    var isReady: Bool {
        configured && state == "connected" && capabilities.calendarRead && hasConfirmedAccount
    }

    var canRetryCalendarInChat: Bool {
        configured && state == "provider_unavailable" && hasConfirmedAccount
    }

    private var hasConfirmedAccount: Bool {
        account?.subject.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
            && account?.email.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
    }
}

struct GoogleCalendarConnectResponse: Codable, Sendable {
    let authorizationUrl: String
    let flowId: String
    let expiresAt: String

    var expiry: Date? {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter.date(from: expiresAt) ?? ISO8601DateFormatter().date(from: expiresAt)
    }

    func matchesCallback(_ url: URL) -> Bool {
        guard GoogleCalendarAuthenticationSession.hasExpectedCallbackRoute(url),
              let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let query = components.queryItems, query.count == 1 else { return false }
        return !flowId.isEmpty && query[0].name == "flowId" && query[0].value == flowId
    }
}

protocol GoogleCalendarConnectionService: Sendable {
    func googleCalendarStatus(flowID: String?) async throws -> GoogleCalendarStatus
    func connectGoogleCalendar() async throws -> GoogleCalendarConnectResponse
    func upgradeGoogleCalendarWriteAccess() async throws -> GoogleCalendarConnectResponse
    func cancelGoogleCalendarFlow(id: String) async throws
    func disconnectGoogleCalendar() async throws
}

struct GoogleCalendarRequestContext {
    let ownerID: String
    let version: Int
    let client: APIClient
}

enum GoogleHouseholdCalendarPurpose: String, Codable, Sendable {
    case household
    case workFreeBusy = "work_free_busy"
    case onCall = "on_call"
    case school
    case activity
    case holidays
    case ignore
}

struct GoogleHouseholdCalendarAttendee: Codable, Equatable, Sendable {
    let contactId: String
    let emails: [String]
}

enum GoogleHouseholdRole: String, Codable, CaseIterable, Sendable {
    case owner, spouse, child, parent, relative, caregiver

    var label: String { rawValue.capitalized }
}

struct GoogleHouseholdRolesSetup: Decodable, Sendable {
    struct Entry: Decodable, Sendable {
        let contactId: String
        let role: GoogleHouseholdRole
    }

    struct EligiblePerson: Decodable, Sendable {
        let id: String
        let isOwner: Bool
    }

    let connectionId: String
    let revision: String?
    let accountEmail: String
    let roles: [Entry]
    let eligible: [EligiblePerson]
}

struct GoogleHouseholdRoleSave: Encodable, Sendable {
    let connectionId: String
    let revision: String?
    let contactId: String
    let role: GoogleHouseholdRole?

    enum CodingKeys: CodingKey { case connectionId, revision, contactId, role }

    func encode(to encoder: Encoder) throws {
        var values = encoder.container(keyedBy: CodingKeys.self)
        try values.encode(connectionId, forKey: .connectionId)
        try values.encode(revision, forKey: .revision)
        try values.encode(contactId, forKey: .contactId)
        try values.encode(role, forKey: .role)
    }
}

struct GoogleHouseholdUsualDriver: Codable, Equatable, Sendable {
    let subjectId: String
    let driverId: String

    enum Edit: Encodable, Sendable {
        case set(GoogleHouseholdUsualDriver)
        case clear

        func encode(to encoder: Encoder) throws {
            var value = encoder.singleValueContainer()
            switch self {
            case .set(let preference): try value.encode(preference)
            case .clear: try value.encodeNil()
            }
        }
    }
}

struct GoogleHouseholdCalendarSetup: Decodable, Sendable {
    struct OnCallSource: Decodable, Sendable {
        let id: String
        let name: String
        let needsConfirmation: Bool
    }

    struct Source: Decodable, Identifiable, Sendable {
        let id: String
        let name: String
        let canShowDetails: Bool
        let canShowBusy: Bool
        let purpose: GoogleHouseholdCalendarPurpose?
        let canSelectOnCall: Bool?
        let subjectContactIds: [String]?
        let attendeeSubjectContactIds: [String]?
        let attendeeSubjectIdentities: [GoogleHouseholdCalendarAttendee]?
        let usualDriver: GoogleHouseholdUsualDriver?
        let usualDriverEligible: Bool?
    }

    struct Person: Decodable, Identifiable, Sendable {
        let id: String
        let name: String
        let emails: [String]
    }

    struct UnavailableBinding: Decodable, Identifiable, Sendable {
        let id: String
        let name: String
        let hasUsualDriver: Bool?
    }

    struct HouseholdPerson: Decodable, Identifiable, Sendable {
        let contactId: String
        let name: String
        let role: GoogleHouseholdRole
        var id: String { contactId }
    }

    struct ParticipantSharing: Decodable, Sendable {
        struct UseStatus: Decodable, Sendable {
            let state: String
            let calendar: String?
            var readback: String {
                let label = ParticipantSharing.label(state)
                guard state == "busy" || state == "titles", let calendar else { return label }
                return "\(calendar) · \(label)"
            }
        }

        let state: String
        let calendar: String?
        let agenda: UseStatus?
        let briefing: UseStatus?
        let coverage: UseStatus?

        static let unavailable = Self(state: "unavailable", calendar: nil, agenda: nil, briefing: nil, coverage: nil)
        var settings: UseStatus { .init(state: state, calendar: calendar) }
        var coverageReadback: String {
            guard let coverage, coverage.state == "busy" || coverage.state == "off" else { return "Unknown" }
            return coverage.readback
        }

        private static func label(_ state: String) -> String {
            switch state {
            case "off": return "Off"
            case "busy": return "Busy times only"
            case "titles": return "Titles and times"
            default: return "Couldn’t check sharing"
            }
        }
    }

    let state: String
    let connectionId: String
    let revision: String?
    let remaining: Int?
    let extendedPurposesAvailable: Bool?
    let onCallAvailable: Bool?
    let onCall: OnCallSource?
    let calendars: [Source]
    let accountEmail: String?
    let people: [Person]?
    let unavailableBindings: [UnavailableBinding]?
    let householdRoles: [HouseholdPerson]?
    let participantSharing: ParticipantSharing?
}

struct GoogleOnCallCalendarSave: Encodable, Sendable {
    let onCallCalendarId: String?
    let connectionId: String
    let revision: String?

    enum CodingKeys: String, CodingKey { case onCallCalendarId, connectionId, revision }

    func encode(to encoder: Encoder) throws {
        var values = encoder.container(keyedBy: CodingKeys.self)
        try values.encode(onCallCalendarId, forKey: .onCallCalendarId)
        try values.encode(connectionId, forKey: .connectionId)
        try values.encode(revision, forKey: .revision)
    }
}

struct GoogleOnCallReadback: Decodable, Sendable {
    struct Window: Decodable, Sendable {
        let timeMin: String
        let timeMax: String
    }
    struct Shift: Decodable, Sendable, Identifiable {
        let occurrenceId: String
        let duty: String
        let start: String
        let end: String
        var id: String { occurrenceId }
    }

    let state: String
    let calendarId: String?
    let revision: String?
    let timeZone: String?
    let window: Window?
    let expiresAt: String?
    let shifts: [Shift]?
}

struct GoogleHouseholdCalendarSave: Encodable, Sendable {
    struct Choice: Encodable, Sendable {
        let id: String
        let purpose: GoogleHouseholdCalendarPurpose
        var subjectContactIds: [String]? = nil
        var attendeeSubjectContactIds: [String]? = nil
        var attendeeSubjectIdentities: [GoogleHouseholdCalendarAttendee]? = nil
        var usualDriver: GoogleHouseholdUsualDriver.Edit? = nil
    }

    let connectionId: String
    let revision: String?
    let choices: [Choice]
}

struct GoogleHouseholdCalendarClearBindings: Encodable, Sendable {
    let connectionId: String
    let revision: String
    let clearBindingsFor: [String]
    var driverOnly: Bool? = nil
}

struct GoogleHouseholdCalendarPreview: Decodable, Sendable {
    struct Row: Decodable, Identifiable, Sendable {
        let id: String
        let title: String
        let calendar: String
        let start: String
        let end: String
        let allDay: Bool
        let subjectLabel: String?
        let usualDriverLabel: String?

        var timeLabel: String {
            if allDay { return "All day" }
            let iso = Date.ISO8601FormatStyle(includingFractionalSeconds: true)
            guard let start = try? iso.parse(start), let end = try? iso.parse(end) else {
                return "Time unavailable"
            }
            return "\(start.formatted(date: .omitted, time: .shortened)) – \(end.formatted(date: .omitted, time: .shortened))"
        }
    }

    let complete: Bool
    let rows: [Row]
}

struct SchoolRhythmSettings: Codable, Equatable, Sendable {
    struct Adjustment: Codable, Equatable, Sendable {
        enum Kind: String, Codable, CaseIterable, Sendable {
            case closed
            case earlyDismissal = "early-dismissal"

            var label: String {
                switch self {
                case .closed: "Closed"
                case .earlyDismissal: "Early dismissal"
                }
            }
        }

        var date: String
        var kind: Kind
        var dismissal: String?
    }

    var schoolName = ""
    var calendarId = ""
    var placeId: String?
    var timeZone = TimeZone.current.identifier
    var weekdays = [1, 2, 3, 4, 5]
    var careStart = ""
    var dismissal = ""
    var careEnd = ""
    var adjustments: [Adjustment] = []
}

struct SchoolRhythmSetup: Decodable, Sendable {
    struct Choice: Decodable, Identifiable, Sendable {
        let id: String
        let name: String
    }

    let revision: String?
    let authorityRevision: String?
    let settings: SchoolRhythmSettings?
    let eligible: Bool
    let active: Bool
    let sources: [Choice]
    let places: [Choice]
}

struct SchoolRhythmSave: Encodable, Sendable {
    let schoolChildId: String
    let expectedRevision: String?
    let expectedAuthority: String?
    let settings: SchoolRhythmSettings?

    private enum CodingKeys: String, CodingKey {
        case schoolChildId, expectedRevision, expectedAuthority, settings
    }

    func encode(to encoder: Encoder) throws {
        var values = encoder.container(keyedBy: CodingKeys.self)
        try values.encode(schoolChildId, forKey: .schoolChildId)
        try values.encode(expectedRevision, forKey: .expectedRevision)
        try values.encode(expectedAuthority, forKey: .expectedAuthority)
        try values.encode(settings, forKey: .settings)
    }
}

struct WeeklyCareDay: Codable, Sendable {
    enum Kind: String, Codable, Sendable { case confirmed, exempt }

    struct Hours: Codable, Sendable {
        var start = ""
        var end = ""
    }

    struct Caregiver: Codable, Sendable {
        let consentRevision: String
        let sourceId: String
        var hours: Hours
    }

    let date: String
    var kind: Kind
    var camp: Hours?
    var ownerCare: Hours?
    var ownerOutOfOffice: Hours?
    var caregiver: Caregiver?
    var primaryDutyBlocksCare: Bool?

    private enum CodingKeys: String, CodingKey {
        case date, kind, camp, ownerCare, ownerOutOfOffice, caregiver, primaryDutyBlocksCare
    }

    func encode(to encoder: Encoder) throws {
        var values = encoder.container(keyedBy: CodingKeys.self)
        try values.encode(date, forKey: .date)
        try values.encode(kind, forKey: .kind)
        if kind == .confirmed {
            try values.encode(camp, forKey: .camp)
            try values.encode(ownerCare, forKey: .ownerCare)
            try values.encodeIfPresent(ownerOutOfOffice, forKey: .ownerOutOfOffice)
            try values.encodeIfPresent(caregiver, forKey: .caregiver)
            if ownerCare != nil, primaryDutyBlocksCare == true {
                try values.encode(true, forKey: .primaryDutyBlocksCare)
            }
        }
    }
}

struct WeeklyCareSetup: Decodable, Sendable {
    struct CaregiverCoverage: Decodable, Sendable {
        let revision: String
        let sourceId: String
        let expiresAt: String
    }

    let revision: String?
    let schoolRevision: String?
    let editable: Bool
    let primaryDutyPolicyEnabled: Bool?
    let days: [WeeklyCareDay]?
    let caregiverCoverage: CaregiverCoverage?
}

struct WeeklyCareSave: Encodable, Sendable {
    let schoolChildId: String
    let careWeek: String
    let expectedRevision: String?
    let schoolRevision: String?
    let days: [WeeklyCareDay]?

    private enum CodingKeys: String, CodingKey {
        case schoolChildId, careWeek, expectedRevision, schoolRevision, days
    }

    func encode(to encoder: Encoder) throws {
        var values = encoder.container(keyedBy: CodingKeys.self)
        try values.encode(schoolChildId, forKey: .schoolChildId)
        try values.encode(careWeek, forKey: .careWeek)
        try values.encode(expectedRevision, forKey: .expectedRevision)
        try values.encode(schoolRevision, forKey: .schoolRevision)
        try values.encode(days, forKey: .days)
    }
}
