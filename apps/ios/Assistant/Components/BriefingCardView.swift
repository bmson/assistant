import SwiftUI

enum BriefingAgendaLayout {
    static func isAllDay(_ time: String) -> Bool {
        let normalized = time.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return normalized == "all day" || normalized.hasPrefix("all day ·")
    }
    static func ordered(_ items: [MessageResponseCard.BriefingCard.AgendaItem]) -> [MessageResponseCard.BriefingCard.AgendaItem] {
        items.filter { isAllDay($0.time) } + items.filter { !isAllDay($0.time) }
    }
    static func displayedTime(_ time: String) -> String {
        guard isAllDay(time) else { return time }
        guard let separator = time.firstIndex(of: "·") else { return "" }
        return String(time[time.index(after: separator)...]).trimmingCharacters(in: .whitespacesAndNewlines)
    }
}

enum DailyBriefingLayout {
    typealias Card = MessageResponseCard.BriefingCard

    struct GroupLabel: Equatable {
        let title: String
        let icon: String
        let count: Int?
    }

    /// Only recognize sentences written by the current or legacy briefing producer.
    /// Preserve the complete subject and sender, and never infer an offset.
    struct Proposal: Equatable {
        let question: String
        let subject: String
        let when: String
        let source: String

        // Match the producer's US civil date, with its optional local time
        // and literal zone. Parsing as an instant would shift some bookings.
        private static func validDate(_ value: String) -> Bool {
            guard !value.contains(where: \.isNewline),
                  value.range(of: #"^[A-Z][a-z]{2} ([1-9]|[12][0-9]|3[01]), [1-9][0-9]{3}(( at |, )([1-9]|1[0-2]):[0-5][0-9][ \u00a0\u202f][AP]M (UTC|(A|C|E|M|P|AK|HA|N)[DS]T|HST|GMT([+-]([0-9]|1[0-3])(:(15|30|45))?|\+14)?))?$"#,
                              options: .regularExpression) != nil else { return false }
            let parts = value.split(whereSeparator: { $0 == " " || $0 == "," })
            let months = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(separator: " ")
            guard parts.count >= 3, let month = months.firstIndex(of: parts[0]),
                  let day = Int(parts[1]), let year = Int(parts[2]) else { return false }
            var calendar = Calendar(identifier: .gregorian)
            calendar.timeZone = TimeZone(secondsFromGMT: 0)!
            return DateComponents(year: year, month: month + 1, day: day).isValidDate(in: calendar)
        }

        init?(_ text: String) {
            // Only bookingOccurrenceLabel's public categories use unquoted names.
            let cancellation = text.hasPrefix("Remove the cancelled ")
            let prefix = cancellation ? "Remove the cancelled " : "Add or update your "
            let suffix = cancellation ? " from your calendar?" : " on your calendar?"
            if text.hasPrefix(prefix), text.hasSuffix(suffix) {
                let parts = text.dropFirst(prefix.count).dropLast(suffix.count)
                    .components(separatedBy: cancellation ? " on " : " for ")
                let labels = ["booking", "flight", "hotel check-in", "hotel check-out", "booking departure", "booking arrival"]
                guard parts.count == 2, labels.contains(parts[0]), Self.validDate(parts[1]) else { return nil }
                question = cancellation ? "Remove from your calendar?" : "Add or update this event?"
                subject = cancellation ? "Cancelled " + parts[0] : parts[0].prefix(1).uppercased() + parts[0].dropFirst()
                when = parts[1]
                source = ""
                return
            }
            let add = "Add or update “"
            let onCalendar = " on your calendar?"
            let before = ". Set a reminder two days before?"
            let eventRequest = text.hasPrefix(add) && text.hasSuffix(onCalendar)
            if eventRequest || (text.hasPrefix("“") && text.hasSuffix(before)) {
                let body = text.dropFirst(eventRequest ? add.count : 1).dropLast(eventRequest ? onCalendar.count : before.count)
                let quoted = body.components(separatedBy: "”")
                guard quoted.count == 2, !body.contains("“"), !body.contains(where: \.isNewline),
                      !quoted[0].trimmingCharacters(in: .whitespaces).isEmpty else { return nil }
                // en-US Intl varies by runtime. Keep either separator and the literal zone.
                let parts = quoted[1].components(separatedBy: eventRequest ? " for " : " is due ")
                guard parts.count == 2,
                      parts[0].isEmpty || (!eventRequest && parts[0].hasPrefix(" from ")
                          && !parts[0].dropFirst(6).trimmingCharacters(in: .whitespaces).isEmpty),
                      Self.validDate(parts[1]) else { return nil }
                question = eventRequest ? "Add or update this event?" : "Set a reminder two days before?"
                subject = quoted[0]
                when = eventRequest ? parts[1] : "Due " + parts[1]
                source = parts[0].isEmpty ? "" : "From " + parts[0].dropFirst(6)
                return
            }
            let calendar = " — add or update your calendar?"
            let reminder = " — want a reminder beforehand?"
            let event = text.hasSuffix(calendar)
            guard event || text.hasSuffix(reminder) else { return nil }
            let body = text.dropLast(event ? calendar.count : reminder.count)
            guard let sender = body.range(of: ", from ", options: .backwards),
                  let date = body[..<sender.lowerBound].range(of: event ? " on " : " due ", options: .backwards)
            else { return nil }
            let value = String(body[date.upperBound..<sender.lowerBound])
            let name = String(body[..<date.lowerBound])
            let from = String(body[sender.upperBound...])
            guard !value.isEmpty, !name.isEmpty, !from.isEmpty else { return nil }
            let formatted = CalendarEventPresentation.dateCaption(value, timeZone: nil) ?? value
            question = event ? "Add or update this event?" : "Set a reminder?"
            subject = name
            when = event ? formatted : "Due " + formatted
            source = "From " + from
        }
    }


    static func isStale(_ item: Card.ListItem) -> Bool {
        item.meta == "Open commitment" && (item.detail.hasPrefix("Still open in your records; no update for at least ")
            || item.detail.hasPrefix("Last updated "))
    }

    static func detail(_ value: String, pastDue: Bool = false) -> String {
        let stale = "Still open in your records; no update for at least "
        if value.hasPrefix(stale) {
            let tail = value.dropFirst(stale.count)
            let boilerplate = ". Check whether this still needs follow-through."
            let age = tail.hasSuffix(boilerplate) ? String(tail.dropLast(boilerplate.count)) : String(tail)
            return "No update for at least " + age
        }
        for prefix in ["Still open in your records; due ", "An open commitment due "] where value.hasPrefix(prefix) {
            return (pastDue ? "Was due " : "Due ") + value.dropFirst(prefix.count)
        }
        return value
    }

    static func title(_ item: Card.ListItem) -> String {
        guard ["Suggestion", "Open commitment", "Past recorded due date"].contains(item.meta) else { return item.title }
        return item.title.split(whereSeparator: \.isWhitespace).joined(separator: " ")
    }


    static func split(kind: String, title: String, items: [Card.ListItem])
        -> (visible: [Card.ListItem], hidden: [Card.ListItem], label: GroupLabel?) {
        // Older briefings can mix approvals and suggestions or past-due
        // promises and inactive ones. Fold only the optional rows.
        let label: (String, String)
        let optional: (Card.ListItem) -> Bool
        switch (kind, title) {
        case ("attention", "Needs you"):
            label = ("Suggestions", "lightbulb")
            optional = { $0.meta == "Suggestion" }
        case ("attention", "Commitments to follow through"):
            label = ("Open commitments", "checkmark.circle")
            optional = isStale
        case ("mail", _), ("news", _), ("goals", _), ("watches", _), ("upcoming", "Coming up"):
            let icons = ["mail": "envelope", "news": "newspaper", "goals": "target", "watches": "eye", "upcoming": "clock"]
            label = (title, icons[kind] ?? "list.bullet")
            optional = { _ in true }
        default: return (items, [], nil)
        }
        guard !title.isEmpty else { return (items, [], nil) }
        var visible: [Card.ListItem] = []
        var hidden: [Card.ListItem] = []
        for row in items {
            if optional(row), row.commitmentActionID == nil, row.invitationRsvpSignalId == nil {
                hidden.append(row)
            } else {
                visible.append(row)
            }
        }
        guard !hidden.isEmpty else { return (items, [], nil) }
        let count = kind == "mail" && title.contains(" of ") ? nil : hidden.count
        return (visible, hidden, .init(title: label.0, icon: label.1, count: count))
    }
}

/// A saved briefing is one message. Ranked alerts and suggestions can be
/// siblings of the briefing card. Summarize the envelope, never its actions.
struct BriefingHighlights {
    typealias Card = MessageResponseCard.BriefingCard
    enum Topic { case mail, personal, suggestion, other }

    struct Highlight {
        let topic: Topic
        let priority: Int
        let deadlineOrder: Int
        let icon: String
        let label: String
        let title: String
        let context: String

        // The title carries the action. Keep the time immediately below it,
        // without a second heading that repeats the deadline or category.
        var caption: String {
            let deadline = context.hasPrefix("Due ") || context.hasPrefix("Was due ")
            if (deadline && ["Commitment", "Past due date", "School deadlines"].contains(label))
                || (label == "Today" && icon == "clock")
                || (label == "Schedule conflict" && title.contains(" overlaps ")) { return context }
            if icon == "lightbulb", label.hasSuffix("?") {
                return [context, label].filter { !$0.isEmpty }.joined(separator: " · ")
            }
            return [label, context].filter { !$0.isEmpty }.joined(separator: " · ")
        }
    }
    let weekly: Bool
    let date: String
    let rows: [Highlight]
    let coverage: [String]
    let weather: String
    let allDay: String
    let takeaway: String

    static func rangeLabel(_ raw: String) -> String {
        let days = raw.components(separatedBy: " to ")
        guard days.count == 2 else { return raw }
        // These are civil dates, not instants. Anchor both ends in the same zone.
        let parser = DateFormatter()
        parser.locale = Locale(identifier: "en_US_POSIX")
        parser.timeZone = TimeZone(secondsFromGMT: 0)
        parser.dateFormat = "yyyy-MM-dd"
        guard let first = parser.date(from: days[0]), let last = parser.date(from: days[1]),
              first <= last, parser.string(from: first) == days[0], parser.string(from: last) == days[1] else { return raw }
        let formatter = DateIntervalFormatter()
        formatter.timeZone = parser.timeZone
        formatter.dateStyle = .medium
        formatter.timeStyle = .none
        return formatter.string(from: first, to: last)
    }

    // The scheduler uses the owner's civil date at both ends. Keep both
    // for overnight intervals and leave unrelated text alone.
    static func weeklyContext(_ detail: String) -> String {
        let interval = detail.replacingOccurrences(
            of: #"^([A-Z][a-z]{2}, [A-Z][a-z]{2} [0-9]{1,2}), ([0-9]{1,2}:[0-9]{2} [AP]M) – \1, ([0-9]{1,2}:[0-9]{2} [AP]M)\. (?:Review both commitments|Confirm who can cover this time)\.$"#,
            with: "$1 · $2–$3", options: .regularExpression)
        return interval.replacingOccurrences(of: #" (Review both commitments|Confirm who can cover this time)\.$"#,
                                             with: "", options: .regularExpression)
    }

    init?(cards: [MessageResponseCard], ownerTimeZoneID: String? = nil, dismissed: Set<String> = []) {
        guard case let .briefing(card)? = cards.first, card.presentation == nil,
              card.isWeeklyReview || card.id.hasPrefix("briefing-") else { return nil }
        var options: [Highlight] = []
        var warnings: [String] = []
        var conditions = ""
        var allDayItems: [String] = []
        var timedSlots = Set<String>()
        var hidDismissed = false
        var uncertainCare = false
        func isDismissed(_ id: String?) -> Bool {
            guard let id, dismissed.contains(id) else { return false }
            hidDismissed = true
            return true
        }
        func ratingID(_ item: Card.ListItem, kind: String) -> String? {
            if kind == "news" { return card.newsDigestRatingID }
            if let id = item.weeklyReviewRatingID { return id }
            if let id = item.weeklyRenewalRatingID, card.weeklyRenewalRatingIDs.contains(id) { return id }
            if let id = item.morningSourceRatingID, card.morningSourceRatingIDs.contains(id) { return id }
            if let id = item.commitmentActionID, card.ordinaryCommitmentRatingIDs.contains(id) { return id }
            return nil
        }
        func needsCareConfirmation(_ title: String, _ detail: String) -> Bool {
            title.hasSuffix("Care coverage needs confirmation") || detail.contains("Care coverage needs confirmation ")
                || detail.contains("Care coverage is unverified.") || detail.contains("Care after pickup is unverified.")
        }
        func add(_ priority: Int, _ icon: String, _ label: String, _ title: String, _ context: String = "",
                 deadlineOrder: Int = 0, topic: Topic = .other) {
            guard !title.isEmpty else { return }
            options.append(.init(topic: topic, priority: priority, deadlineOrder: deadlineOrder, icon: icon, label: label, title: title,
                                 context: context == title || context == label ? "" : context))
        }
        func addMail(subject raw: String, sender: String) {
            let subject = raw.split(whereSeparator: { $0.isWhitespace }).joined(separator: " ")
            let clean = subject.replacingOccurrences(of: #"(?i)^(?:(?:re|fwd?):\s*)+"#,
                with: "", options: .regularExpression)
            let headline = clean.isEmpty ? subject : clean
            add(7, "envelope", "Email", headline.isEmpty ? sender : headline, sender, topic: .mail)
        }
        for sibling in cards.dropFirst() {
            if card.isWeeklyReview, case let .status(id, title, detail, _, _, _, _) = sibling,
               id.hasPrefix("vehicle-service:") {
                if !isDismissed(id) { add(5, "car", "Maintenance", title, detail) }
                continue
            }
            guard case let .proactiveAlert(id, category, urgency, title, summary, _, _, _, details) = sibling else {
                // Keep unfamiliar combinations on the normal, fully visible path.
                return nil
            }
            if category == "school", needsCareConfirmation(title, summary) { uncertainCare = true }
            if isDismissed(id) { continue }
            if !card.isWeeklyReview, category == "email", ["Email update", "Review email"].contains(urgency) {
                let from = details.first { $0.label == "From" }?.value
                    ?? (summary.hasPrefix("From ") ? String(summary.dropFirst(5)) : "")
                addMail(subject: title, sender: from)
                continue
            }
            let critical = category == "security" || urgency == "Check coverage"
            let detail = DailyBriefingLayout.detail(summary)
            let commitment = category == "commitment"
            let deadline = commitment && (detail.hasPrefix("Due ") || detail.hasPrefix("Was due "))
            let tomorrow = deadline && detail.hasPrefix("Due tomorrow")
            let today = deadline && (detail.hasPrefix("Due today") || detail.hasPrefix("Was due today"))
            let upcoming = urgency == "Upcoming" && !today && !tomorrow
            let icon = critical ? "exclamationmark.triangle" : commitment ? "checkmark.circle" : "bell"
            let label = deadline && ["Today", "Upcoming"].contains(urgency)
                ? (detail.hasPrefix("Was due ") ? "Past due date" : "Commitment") : urgency
            add(critical ? 0 : upcoming ? 5 : 2, icon, label.isEmpty ? "For you" : label, title, detail,
                deadlineOrder: tomorrow ? 1 : 0, topic: commitment ? .personal : .other)
        }
        if card.isWeeklyReview && !card.lead.isEmpty { warnings.append(card.lead) }
        for section in card.sections {
            switch section {
            case let .weather(_, _, temperature, condition, _, detail):
                let rain = detail.components(separatedBy: " · ").first { $0.hasSuffix("% chance of rain") }
                conditions = [temperature, condition, rain ?? ""].filter { !$0.isEmpty }.joined(separator: " · ")
            case let .agenda(_, complete, omitted, items):
                if !complete { warnings.append("Some calendars could not be read.") }
                else if (omitted ?? 0) > 0 { warnings.append("Calendar coverage is partial.") }

                for item in items {
                    let conflict = item.flag == "conflict"
                    let flagged = !item.flag.isEmpty || !item.note.isEmpty
                    let time = card.agendaTimeLabel(for: item, ownerTimeZoneID: ownerTimeZoneID)
                    let when = [item.day, time].filter { !$0.isEmpty }.joined(separator: " · ")
                    // An observance should not consume the appointment slot. Keep
                    // flagged days in the urgent lane, including care and conflicts.
                    if !flagged && (BriefingAgendaLayout.isAllDay(time) || item.day == "All day") {
                        let day = item.day == "Today" || item.day == "All day" ? "" : item.day
                        let text = [day, item.title].filter { !$0.isEmpty }.joined(separator: " · ")
                        if !allDayItems.contains(text) { allDayItems.append(text) }
                        continue
                    }
                    let detail = [item.note, item.location].filter { !$0.isEmpty && $0 != item.title }.joined(separator: " · ")
                    if flagged {
                        add(1, "exclamationmark.triangle", conflict ? "Conflict · \(when)" : when, item.title, detail)
                    } else {
                        guard timedSlots.insert(when).inserted else { continue }
                        // Leave space for a deadline or a useful heads-up before a second appointment.
                        add(timedSlots.count == 1 ? 3 : 6, "calendar", when, item.title, detail)
                    }
                }
            case let .list(kind, title, items, _, _, _, _, _):
                for item in items {
                    let proposal = item.meta == "Suggestion" ? DailyBriefingLayout.Proposal(item.title) : nil
                    let text = proposal?.subject ?? DailyBriefingLayout.title(item)
                    let detail = DailyBriefingLayout.detail(item.detail, pastDue: item.meta == "Past recorded due date")
                    if title == "Calendar coverage" {
                        warnings.append(item.title)
                        continue
                    }
                    let careCheck = ["Week-ahead logistics", "School care", "School pickup"].contains(title)
                        && needsCareConfirmation(text, detail)
                    if careCheck { uncertainCare = true }
                    if !dismissed.isEmpty, isDismissed(ratingID(item, kind: kind)) { continue }
                    if title.hasPrefix("Security") || title.contains("overlap") || title.contains("conflict") {
                        add(0, "exclamationmark.triangle", title, text, detail)
                    } else if item.meta == "Suggestion" {
                        add(proposal == nil ? 10 : 5, "lightbulb", proposal?.question ?? "Suggestion", text, proposal?.when ?? detail, topic: .suggestion)
                    } else if title == "Commitments to follow through" {
                        let old = DailyBriefingLayout.isStale(item)
                        let overdue = item.meta == "Past recorded due date" || detail.hasPrefix("Was due ")
                        let today = detail.hasPrefix("Due today") || detail.hasPrefix("Was due today")
                        let tomorrow = detail.hasPrefix("Due tomorrow")
                        add(old ? 9 : overdue || today || tomorrow ? 2 : 5, "checkmark.circle",
                            overdue ? "Past due date" : "Commitment", text, detail,
                            deadlineOrder: today ? 0 : tomorrow ? 1 : overdue ? 2 : 0, topic: .personal)
                    } else if title == "Needs you" || item.invitationRsvpSignalId != nil {
                        add(1, "hand.raised", item.invitationRsvpSignalId != nil ? "RSVP" : "Needs you", text, detail)
                    } else if card.isWeeklyReview {
                        if title == "Week-ahead logistics" {
                            let overlap = text.contains(" overlaps ")
                            let care = careCheck || text.hasSuffix("Care coverage needed") || text.hasSuffix("Early pickup")
                                || text.hasPrefix("Early dismissal all week, pickups at ")
                                || detail.contains("Care coverage needed ")
                            let context = Self.weeklyContext(detail)
                            let change = overlap || text.hasSuffix("School closed") || item.weeklyReviewRatingID != nil
                            add(care ? 1 : change ? 2 : 3, overlap ? "calendar.badge.exclamationmark" : "calendar",
                                care ? "School" : overlap ? "Schedule conflict" : "", text, context)
                        } else {
                            let deadline = ["Renewing in three days", "Birthday shipping", "Holiday shipping"].contains(title)
                            add(deadline ? 2 : 4, "calendar", title, text, detail)
                        }
                    } else if kind == "attention" {
                        add(2, "bell", title, text, detail)
                    } else if kind == "upcoming" && (!item.meta.isEmpty || !detail.isEmpty) {
                        add(4, "calendar.badge.clock", title, text,
                            [item.meta, detail].filter { !$0.isEmpty }.joined(separator: " · "))
                    } else if kind == "mail" {
                        // The saved mail list is already curated and ordered. The sender
                        // is the row title and the subject is the unmodified detail.
                        addMail(subject: item.detail, sender: text)
                    } else if kind == "watches" {
                        add(7, "eye", "", text, detail, topic: .personal)
                    } else if kind == "goals" {
                        let action = detail.components(separatedBy: " — next: ").last ?? detail
                        add(7, "target", "Goal", text, action.isEmpty ? detail : action, topic: .personal)
                    } else if kind == "news" {
                        add(8, "newspaper", "News", text, topic: .personal)
                    } else {
                        add(8, "bookmark", title, text,
                            [item.meta, detail].filter { !$0.isEmpty }.joined(separator: " · "))
                    }
                }
            }
        }
        // The uncertainty applies to the whole briefing even if the source row
        // is dismissed or falls outside the three selected highlights.
        let warning = "Some care coverage could not be verified."
        if uncertainCare, !warnings.contains(where: { $0.contains(warning) }) { warnings.append(warning) }
        let lead = card.lead.trimmingCharacters(in: .whitespacesAndNewlines)
        let usefulLead = !lead.isEmpty && !lead.hasPrefix("Briefing:")
            && lead != "Your briefing is ready." && lead != "Here’s your personal news."
        // A saved departure instruction can lead even a crowded day.
        if !card.isWeeklyReview, usefulLead, !hidDismissed, dismissed.isEmpty,
           lead.range(of: #"^(Leave by|Leave at|Depart by|Head out by)\b"#,
                      options: [.regularExpression, .caseInsensitive]) != nil {
            let instruction = lead.range(of: #"\. (?=[A-Z])"#, options: .regularExpression)
                .map { String(lead[..<$0.lowerBound]) } ?? lead
            add(1, "clock", "Today", instruction)
        }
        // A stable sort retains the server's order within each priority.
        var seen = Set<[String]>()
        let ranked = options.sorted {
            ($0.priority, $0.deadlineOrder) < ($1.priority, $1.deadlineOrder)
        }.filter {
            seen.insert([$0.label, $0.title, $0.context]).inserted
        }
        var selected = Array(ranked.filter { $0.priority <= 2 || (!card.isWeeklyReview && $0.priority == 3) }.prefix(3))
        if !card.isWeeklyReview {
            // Keep room for one curated email and one personal update before
            // adding routine appointments. A fourth slot is reserved for these.
            func include(_ limit: Int, matching: (Highlight) -> Bool) {
                guard selected.count < limit,
                      let next = ranked.first(where: { row in
                          matching(row) && !selected.contains { $0.title.localizedCaseInsensitiveCompare(row.title) == .orderedSame }
                      }) else { return }
                selected.append(next)
            }
            include(4) { $0.topic == .mail }
            if !selected.contains(where: { $0.topic == .personal }) {
                include(4) { $0.priority < 9 && $0.topic == .personal }
            }
            let limit = selected.contains { $0.topic == .mail || $0.topic == .personal } ? 4 : 3
            let quiet = selected.isEmpty
            include(limit) {
                (4...5).contains($0.priority) && $0.topic != .personal && ($0.topic != .suggestion || quiet)
            }
            include(limit) { $0.priority == 6 }
        }
        if selected.isEmpty, let first = ranked.first { selected.append(first) }
        rows = selected
        allDay = allDayItems.first.map { "All day · " + $0 } ?? ""
        let uniqueLead = usefulLead && lead.count <= 120 && !lead.contains(where: \.isNewline)
            && !options.contains { lead.localizedCaseInsensitiveContains($0.title) }
            && !allDayItems.contains { lead.localizedCaseInsensitiveContains($0) }
        // Never use the original prose to reintroduce a dismissed card.
        takeaway = !card.isWeeklyReview && !hidDismissed && dismissed.isEmpty && uniqueLead
            && selected.count < 3 ? lead : ""
        coverage = warnings
        weekly = card.isWeeklyReview
        date = weekly ? Self.rangeLabel(card.date) : card.date
        weather = conditions
    }
}

struct BriefingOverview: View {
    let highlights: BriefingHighlights
    let open: () -> Void

    private static func calendarWarning(_ warning: String) -> Bool {
        let message = warning.trimmingCharacters(in: CharacterSet(charactersIn: "."))
        return ["Some calendars could not be read", "Some calendars could not be checked",
                "Calendar coverage is partial"].contains(message)
    }

    @Environment(\.colorScheme) private var scheme
    @Environment(\.dynamicTypeSize) private var typeSize
    private var accent: Color { AssistantTheme.accent(for: scheme) }
    private var muted: Color { AssistantTheme.inkMuted(for: scheme) }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Button(action: open) {
                VStack(alignment: .leading, spacing: 4) {
                    HStack(spacing: 8) {
                        Label(highlights.weekly ? "Week ahead" : "Daily briefing",
                              systemImage: highlights.weekly ? "calendar" : "sun.max.fill")
                            .font(.headline).foregroundStyle(accent)
                        if let warning = highlights.coverage.first(where: Self.calendarWarning) {
                            Image(systemName: "exclamationmark.triangle")
                                .font(.caption).foregroundStyle(muted).accessibilityLabel(warning)
                        }
                    }
                    let subtitle = [highlights.date, highlights.weather].filter { !$0.isEmpty }
                        .joined(separator: typeSize.isAccessibilitySize ? "\n" : "   ·   ")
                    if !subtitle.isEmpty { Text(subtitle).font(.subheadline).foregroundStyle(muted) }
                }
                .multilineTextAlignment(.leading)
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading).contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("assistant.briefing.details")
            .accessibilityAddTraits(.isHeader)
            .accessibilityHint("Opens the saved briefing and its actions")
            if !highlights.takeaway.isEmpty {
                Text(highlights.takeaway).font(.body).fixedSize(horizontal: false, vertical: true)
            }
            ForEach(Array(highlights.coverage.filter { !Self.calendarWarning($0) }.enumerated()), id: \.offset) { _, warning in
                Label(warning, systemImage: "exclamationmark.triangle").font(.subheadline)
            }
            ForEach(Array(highlights.rows.enumerated()), id: \.offset) { index, row in
                HStack(alignment: .top, spacing: 12) {
                    Image(systemName: row.icon).foregroundStyle(accent)
                        .frame(width: 20).padding(.top, 2).accessibilityHidden(true)
                    VStack(alignment: .leading, spacing: 3) {
                        Text(row.title)
                            .font(index == 0 ? .title3.weight(.semibold) : .body.weight(.medium))
                            .lineLimit(typeSize.isAccessibilitySize || row.priority <= 1 ? nil : 2)
                        if !row.caption.isEmpty {
                            Text(row.caption).font(.subheadline).foregroundStyle(muted)
                                .lineLimit(typeSize.isAccessibilitySize || row.priority <= 1 ? nil : 2)
                        }
                    }
                }
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityElement(children: .combine)
            }
            if !highlights.allDay.isEmpty {
                Text(highlights.allDay).font(.subheadline).foregroundStyle(muted)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .foregroundStyle(AssistantTheme.ink(for: scheme))
        .padding(.horizontal, 20).padding(.vertical, 18)
        .assistantCard(in: scheme, padded: false)
    }
}


/// The daily briefing: its one-line lead, then short labelled sections — the
/// schedule by day, the weather in one line, and lists for what needs the
/// owner. Older agenda rows without a card zone use the configured owner zone.
struct BriefingCardView: View {
    let card: MessageResponseCard.BriefingCard
    private let invitationRsvpMessageId: String?
    private let openApprovals: (() -> Void)?
    private let savedCommitmentActionCardIDs: Set<String>

    @Environment(AppModel.self) private var model: AppModel?
    @State private var isSyncingPhoneCalendars = false
    @State private var phoneCalendarSyncResult: PhoneCalendarManualSyncResult?

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.conversationViewportWidth) private var conversationViewportWidth
    @Environment(\.responseCardIsEmbedded) private var isEmbedded

    private var stacksEventRows: Bool {
        guard let width = conversationViewportWidth, width.isFinite, width > 0 else { return true }
        return dynamicTypeSize.isAccessibilitySize || width <= 360
    }

#if DEBUG
    @Environment(\.eventRhythmReview) private var eventReview
#endif
    private var expandsEventOverflowForReview: Bool {
#if DEBUG
        eventReview?.expandsOverflow == true
#else
        false
#endif
    }

    private var stacksRows: Bool { dynamicTypeSize.isAccessibilitySize }
    private var bottomInsetCompensation: CGFloat {
        guard !card.sections.isEmpty || !card.date.isEmpty || !card.lead.isEmpty else { return 0 }
        return isEmbedded ? -22 : -24
    }

    private let ownerTimeZoneID: String?

    init(card: MessageResponseCard.BriefingCard, ownerTimeZoneID: String? = nil,
         invitationRsvpMessageId: String? = nil, openApprovals: (() -> Void)? = nil,
         savedCommitmentActionCardIDs: Set<String> = []) {
        self.card = card
        self.ownerTimeZoneID = ownerTimeZoneID
        self.invitationRsvpMessageId = invitationRsvpMessageId
        self.openApprovals = openApprovals
        self.savedCommitmentActionCardIDs = savedCommitmentActionCardIDs
    }

    var body: some View {
        Group {
            if card.presentation == .calendarAgenda {
                calendarAgendaBody
            } else if card.isWeeklyReview || card.id.hasPrefix("briefing-") {
                dailyBody
            } else {
                legacyBody
            }
        }
    }

    private var briefingHeader: some View {
        HStack(alignment: .top, spacing: 8) {
            Text(card.presentation == .calendarAgenda
                 ? (card.title.isEmpty ? "Agenda" : card.title)
                 : (card.isWeeklyReview ? "Weekly review" : "Briefing"))
                .assistantTextStyle(.title)
                .frame(maxWidth: .infinity, minHeight: 24, alignment: .leading)
                .accessibilityAddTraits(.isHeader)
            Image(systemName: "sun.max")
                .font(.system(size: 20))
                .foregroundStyle(AssistantTheme.accent(for: colorScheme))
                .frame(width: 24, height: 24)
                .accessibilityHidden(true)
        }
        .padding(24)
        .overlay(alignment: .bottom) { AssistantDivider(strong: true) }
        .padding(.horizontal, -24)
        .padding(.top, -24)
    }

    @ViewBuilder
    private var introduction: some View {
        if !card.date.isEmpty || !card.lead.isEmpty {
            VStack(alignment: .leading, spacing: 16) {
                if !card.date.isEmpty {
                    HStack(alignment: .top, spacing: 8) {
                        Image(systemName: "calendar")
                            .font(.system(size: 16))
                            .frame(width: 24, height: 24)
                            .accessibilityHidden(true)
                        Text(card.date).assistantTextStyle(.supporting)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    .foregroundStyle(AssistantTheme.inkMuted(for: colorScheme))
                }
                if !card.lead.isEmpty {
                    Text(card.lead).assistantTextStyle(.body)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.vertical, 24)
        }
    }

    // The briefing heading opens the original content and every saved action.
    private var dailyBody: some View {
        VStack(alignment: .leading, spacing: 16) {
            Text(card.isWeeklyReview ? "Week ahead" : "Daily briefing")
                .font(.headline).accessibilityAddTraits(.isHeader)
            if !card.date.isEmpty {
                Text(card.isWeeklyReview ? BriefingHighlights.rangeLabel(card.date) : card.date)
                    .font(.subheadline).foregroundStyle(AssistantTheme.inkMuted(for: colorScheme))
            }
            if !card.lead.isEmpty { Text(card.lead).fixedSize(horizontal: false, vertical: true) }
            householdCalendarLink
            ForEach(Array(card.sections.enumerated()), id: \.offset) { _, section in
                AssistantDivider()
                if case let .list(kind, title, items, _, _, _, _, _) = section, title == "Needs you" {
                    let group = DailyBriefingLayout.split(kind: kind, title: title, items: items)
                    if !group.visible.isEmpty {
                        heading(title)
                        listContents(kind: kind, items: group.visible)
                    }
                    if !group.hidden.isEmpty {
                        heading("Suggestions")
                        listContents(kind: kind, items: group.hidden)
                    }
                } else {
                    sectionView(section)
                }
            }
        }
        .foregroundStyle(AssistantTheme.ink(for: colorScheme))
        .accessibilityElement(children: .contain)
    }

    private var legacyBody: some View {
        VStack(alignment: .leading, spacing: 0) {
            briefingHeader
            introduction
            householdCalendarLink
            ForEach(Array(card.sections.enumerated()), id: \.offset) { _, section in
                sectionView(section)
                    .padding(.vertical, 24)
                    .overlay(alignment: .top) { AssistantDivider().opacity(0.5).padding(.horizontal, -24) }
            }
        }
        .padding(.bottom, bottomInsetCompensation)
        .accessibilityElement(children: .contain)
    }

    @ViewBuilder
    private func calendarCoverageLine(_ fallback: String) -> some View {
        if card.offersPhoneCalendarSync, let model {
            if isSyncingPhoneCalendars {
                HStack(spacing: 8) {
                    ProgressView().accessibilityHidden(true)
                    Text("Syncing iPhone calendars…")
                }
                .font(.footnote)
                .accessibilityIdentifier("assistant.agenda.calendar-sync.progress")
            } else if case .complete? = phoneCalendarSyncResult {
                Text("Calendar snapshot synced. Ask again for updated coverage.")
                    .font(.footnote)
                    .accessibilityIdentifier("assistant.agenda.calendar-sync.result")
            } else {
                let detail: String = switch phoneCalendarSyncResult {
                case .incomplete: "Snapshot synced with incomplete coverage."
                case .unconfirmed: "Calendar sync couldn’t be confirmed."
                default: "Coverage is incomplete."
                }
                let canSync = model.canSyncPhoneCalendarsFromAgenda
                let action = canSync ? "Sync now" : "Open iPhone calendars"
                Button {
                    if canSync {
                        guard !isSyncingPhoneCalendars, !model.phoneCalendarSharing.isWorking,
                              model.canSyncPhoneCalendarsFromAgenda else { return }
                        isSyncingPhoneCalendars = true
                        Task {
                            let result = await model.refreshPhoneCalendarSharingSnapshot()
                            phoneCalendarSyncResult = result
                            isSyncingPhoneCalendars = false
                            let announcement: String = switch result {
                            case .complete: "Calendar snapshot synced. Ask again for updated coverage."
                            case .incomplete: "Snapshot synced with incomplete coverage."
                            case .unconfirmed: "Calendar sync couldn’t be confirmed."
                            }
                            AccessibilityNotification.Announcement(announcement).post()
                        }
                    } else {
                        model.navigationPath.append(.phoneCalendars)
                    }
                } label: {
                    Text("\(Text(detail).foregroundStyle(AssistantTheme.inkMuted(for: colorScheme))) \(Text(action).fontWeight(.semibold))")
                        .font(.footnote)
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .foregroundStyle(AssistantTheme.accent(for: colorScheme))
                .disabled(model.phoneCalendarSharing.isWorking)
                .accessibilityLabel(action)
                .accessibilityValue(detail)
                .accessibilityIdentifier("assistant.agenda.calendar-sync")
            }
        } else {
            Text(fallback)
                .font(.footnote)
                .foregroundStyle(AssistantTheme.inkMuted(for: colorScheme))
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    private var calendarAgendaBody: some View {
        let coverageSections = card.sections.filter { section in
            guard card.compactCoverage != nil,
                  case let .list(kind, title, _, _, _, _, _, _) = section,
                  kind == "attention" else { return false }
            return title == "Calendars not checked" || title == "Calendar read coverage"
        }
        return VStack(alignment: .leading, spacing: 0) {
            briefingHeader
            introduction
            if let coverage = card.compactCoverage, !coverage.isEmpty {
                calendarCoverageLine(coverage).padding(.bottom, 16)
            }
            householdCalendarLink
            ForEach(Array(card.sections.enumerated()), id: \.offset) { _, section in
                if !coverageSections.contains(section) {
                    calendarSection(section)
                        .padding(.vertical, 24)
                        .overlay(alignment: .top) { AssistantDivider().opacity(0.5).padding(.horizontal, -24) }
                }
            }
            if !coverageSections.isEmpty {
                CardDisclosure(collapsedLabel: "Calendar coverage details", expandedLabel: "Hide calendar coverage details", standalone: false) {
                    VStack(alignment: .leading, spacing: 8) {
                        ForEach(Array(coverageSections.enumerated()), id: \.offset) { _, section in
                            sectionView(section)
                        }
                    }
                }
            }
        }
        .padding(.bottom, bottomInsetCompensation)
        .accessibilityElement(children: .contain)
    }

    @ViewBuilder private var householdCalendarLink: some View {
        if let url = card.householdCalendarLink {
            Link(destination: url) {
                Text("View shared calendar")
                    .assistantTextStyle(.supporting).fontWeight(.semibold)
                    .frame(minWidth: 44, minHeight: 44, alignment: .leading)
                    .contentShape(Rectangle())
            }
        }
    }

    @ViewBuilder
    private func calendarSection(_ section: MessageResponseCard.BriefingCard.Section) -> some View {
        switch section {
        case let .agenda(title, complete, omittedCount, items):
            calendarAgendaSection(title: title, complete: complete, omittedCount: omittedCount, items: items)
        case let .list(kind, title, items, overlaps, overlapCount, overlapsTruncated, itemCount, itemsTruncated):
            if kind == "attention" && (!overlaps.isEmpty || itemCount != nil) {
                attentionSection(title: title, items: items, overlaps: overlaps, overlapCount: overlapCount,
                    overlapsTruncated: overlapsTruncated, itemCount: itemCount, itemsTruncated: itemsTruncated)
            } else if kind == "attention" && title == "Calendar source differences" {
                VStack(alignment: .leading, spacing: 8) {
                    heading(title)
                    ForEach(Array(items.enumerated()), id: \.offset) { _, item in listRow(item) }
                }
            } else {
                VStack(alignment: .leading, spacing: 8) {
                    heading(title)
                    ForEach(Array(items.enumerated()), id: \.offset) { _, item in listRow(item) }
                }
            }
        case .weather:
            sectionView(section)
        }
    }

    private func calendarAgendaSection(
        title: String,
        complete: Bool,
        omittedCount: Int?,
        items: [MessageResponseCard.BriefingCard.AgendaItem]
    ) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            dayHeading(title)
            let mixedCalendars = Set(items.flatMap(\.calendars)).count > 1
            let initial = Array(items.prefix(6))
            groupedCalendarRows(initial, showCalendarAttribution: mixedCalendars)
            if items.count > 6 {
                CardDisclosure(collapsedLabel: "Showing 6 of \(items.count) · Show all", expandedLabel: "Show fewer", standalone: false,
                               initiallyExpanded: expandsEventOverflowForReview) {
                    VStack(alignment: .leading, spacing: 0) {
                        ForEach(Array(items.dropFirst(6).enumerated()), id: \.element.id) { index, item in
                            if index > 0 { eventDivider("new.divider:\(item.id)") }
                            calendarAgendaRow(item, showCalendarAttribution: mixedCalendars)
                        }
                    }
                }
            }
            AssistantInlineAddressMap(locations: items.map(\.location))
            if let omittedCount {
                Text("\(omittedCount) additional \(omittedCount == 1 ? "event is" : "events are") not shown.")
                    .font(.caption).foregroundStyle(AssistantTheme.inkMuted(for: colorScheme))
                    .fixedSize(horizontal: false, vertical: true)
            }
            if !complete && card.compactCoverage == nil {
                Text("Some calendars could not be read, so this may be incomplete.")
                    .font(.caption).foregroundStyle(AssistantTheme.inkMuted(for: colorScheme))
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    private func groupedCalendarRows(
        _ items: [MessageResponseCard.BriefingCard.AgendaItem],
        showCalendarAttribution: Bool
    ) -> some View {
        let groups: [MessageResponseCard.BriefingCard.AgendaItem.TimeCategory] = [.allDay, .timed, .timeUnavailable]
            .filter { group in
                items.contains { $0.timeCategory == group }
        }
        return VStack(alignment: .leading, spacing: 24) {
            ForEach(groups, id: \.self) { group in
                VStack(alignment: .leading, spacing: 8) {
                    heading(group.title)
                        .eventRhythmFrame("new.heading:\(group.title)")
                    VStack(alignment: .leading, spacing: 0) {
                        ForEach(Array(items.filter { $0.timeCategory == group }.enumerated()), id: \.element.id) { index, item in
                            if index > 0 { eventDivider("new.divider:\(item.id)") }
                            calendarAgendaRow(item, showCalendarAttribution: showCalendarAttribution,
                                              visibleCategory: group == .timed ? nil : group.title)
                        }
                    }
                }
                .eventRhythmFrame("new.group:\(group.title)")
            }
        }
    }

    private func calendarAgendaRow(
        _ item: MessageResponseCard.BriefingCard.AgendaItem,
        showCalendarAttribution: Bool,
        visibleCategory: String? = nil
    ) -> some View {
        let calendarNames = item.calendars.reduce(into: [String]()) { names, name in
            if !names.contains(name) { names.append(name) }
        }
        let timeLabel: String
        if item.timeCategory == .allDay {
            timeLabel = item.time.isEmpty ? "All day" : item.time
        } else if item.timeCategory == .timeUnavailable {
            timeLabel = item.time.isEmpty ? "Time unavailable" : item.time
        } else {
            timeLabel = card.agendaTimeLabel(for: item, ownerTimeZoneID: ownerTimeZoneID)
        }
        let displayedTime = visibleCategory == "All day" ? BriefingAgendaLayout.displayedTime(timeLabel)
            : (timeLabel == visibleCategory ? "" : timeLabel)
        let details = VStack(alignment: .leading, spacing: 8) {
            eventText(item, time: displayedTime, prefix: "new")
            if showCalendarAttribution && !calendarNames.isEmpty {
                Text(calendarNames.joined(separator: " · "))
                    .assistantTextStyle(.supporting).foregroundStyle(AssistantTheme.inkMuted(for: colorScheme))
                    .fixedSize(horizontal: false, vertical: true)
            }
            calendarActions(item)
        }
        .eventRhythmFrame("new.details:\(item.id)")
        return details
        .frame(maxWidth: .infinity, alignment: .leading)
        .eventRhythmFrame("new.row:\(item.id)")
        .accessibilityElement(children: .contain)
    }

    @ViewBuilder
    private func calendarActions(_ item: MessageResponseCard.BriefingCard.AgendaItem) -> some View {
        if stacksRows {
            VStack(alignment: .leading, spacing: 2) { calendarActionLinks(item) }
        } else {
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 12) { calendarActionLinks(item) }
                VStack(alignment: .leading, spacing: 2) { calendarActionLinks(item) }
            }
        }
    }

    @ViewBuilder
    private func calendarActionLinks(_ item: MessageResponseCard.BriefingCard.AgendaItem) -> some View {
        ForEach(Array(item.calendarLinks.enumerated()), id: \.offset) { _, link in
            if let url = URL(string: link.url) {
                Link(destination: url) {
                    Label(link.label, systemImage: "calendar")
                        .assistantTextStyle(.supporting).fontWeight(.medium).frame(minHeight: 44, alignment: .leading)
                }
                .accessibilityLabel("Open \(item.title) in \(link.label)")
                .tint(AssistantTheme.accent(for: colorScheme))
            }
        }
        if let meeting = item.meetingLink, let url = URL(string: meeting.url) {
            Link(destination: url) {
                Label(meeting.label.isEmpty ? "Join meeting" : meeting.label, systemImage: "video.fill")
                    .assistantTextStyle(.supporting).fontWeight(.medium).frame(minHeight: 44, alignment: .leading)
            }
            .accessibilityLabel("Join meeting for \(item.title)")
            .tint(AssistantTheme.accent(for: colorScheme))
        }
    }

    private func attentionSection(
        title: String,
        items: [MessageResponseCard.BriefingCard.ListItem],
        overlaps: [MessageResponseCard.BriefingCard.Overlap],
        overlapCount: Int?,
        overlapsTruncated: Bool,
        itemCount: Int?,
        itemsTruncated: Bool
    ) -> some View {
        let availableItems = itemsTruncated && !items.isEmpty ? Array(items.dropLast()) : items
        let limitNotice = itemsTruncated ? items.last : nil
        return VStack(alignment: .leading, spacing: 8) {
            heading(title)
            ForEach(Array(items.enumerated()), id: \.offset) { _, item in
                if item.title == title && itemCount == nil {
                    VStack(alignment: .leading, spacing: 2) {
                        if !item.detail.isEmpty {
                            Text(item.detail)
                                .font(.caption)
                                .foregroundStyle(AssistantTheme.inkMuted(for: colorScheme))
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        if !item.meta.isEmpty {
                            Text(item.meta)
                                .font(.caption2.monospaced().weight(.semibold))
                                .foregroundStyle(AssistantTheme.inkMuted(for: colorScheme))
                        }
                    }
                } else if itemCount == nil {
                    listRow(item)
                }
            }
            if itemCount != nil {
                VStack(alignment: .leading, spacing: 8) {
                    ForEach(Array(availableItems.prefix(3).enumerated()), id: \.offset) { _, item in
                        listRow(item)
                    }
                }
                if availableItems.count > 3 {
                    CardDisclosure(
                        collapsedLabel: "Show \(availableItems.count - 3) more",
                        expandedLabel: "Show fewer",
                        standalone: false
                    ) {
                        VStack(alignment: .leading, spacing: 8) {
                            ForEach(Array(availableItems.dropFirst(3).enumerated()), id: \.offset) { _, item in
                                listRow(item)
                            }
                        }
                    }
                }
                if let limitNotice {
                    Text(limitNotice.title)
                        .font(.caption)
                        .foregroundStyle(AssistantTheme.inkMuted(for: colorScheme))
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            VStack(alignment: .leading, spacing: 8) {
                ForEach(Array(overlaps.prefix(3).enumerated()), id: \.offset) { _, overlap in
                    overlapRow(overlap)
                }
            }
            if overlaps.count > 3 {
                CardDisclosure(
                    collapsedLabel: "Show \(overlaps.count - 3) more",
                    expandedLabel: "Show fewer",
                    standalone: false
                ) {
                    VStack(alignment: .leading, spacing: 8) {
                        ForEach(Array(overlaps.dropFirst(3).enumerated()), id: \.offset) { _, overlap in
                            overlapRow(overlap)
                        }
                    }
                }
            }
            if overlapsTruncated {
                let total = overlapCount ?? overlaps.count
                Text("\(overlaps.count) overlap details available of \(total) possible overlaps.")
                    .font(.caption)
                    .foregroundStyle(AssistantTheme.inkMuted(for: colorScheme))
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    private func overlapRow(_ overlap: MessageResponseCard.BriefingCard.Overlap) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(overlap.title)
                .font(.subheadline.weight(.medium))
                .foregroundStyle(AssistantTheme.ink(for: colorScheme))
                .fixedSize(horizontal: false, vertical: true)
            if !overlap.detail.isEmpty {
                Text(overlap.detail)
                    .font(.caption)
                    .foregroundStyle(AssistantTheme.inkMuted(for: colorScheme))
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .accessibilityElement(children: .combine)
    }

    @ViewBuilder
    private func sectionView(_ section: MessageResponseCard.BriefingCard.Section) -> some View {
        switch section {
        case let .agenda(_, complete, omittedCount, items):
            agenda(items, complete: complete, omittedCount: omittedCount)
        case let .weather(title, location, temperature, condition, symbol, detail):
            VStack(alignment: .leading, spacing: 6) {
                heading(title.isEmpty ? "Weather" : title)
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Image(systemName: symbolName(symbol))
                        .symbolRenderingMode(.hierarchical)
                        .foregroundStyle(AssistantTheme.accent(for: colorScheme))
                        .accessibilityHidden(true)
                    Text(temperature)
                        .font(.subheadline.weight(.semibold))
                        .monospacedDigit()
                        .foregroundStyle(AssistantTheme.ink(for: colorScheme))
                    Text([condition, detail, location].filter { !$0.isEmpty }.joined(separator: " · "))
                        .font(.subheadline)
                        .foregroundStyle(AssistantTheme.inkMuted(for: colorScheme))
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .accessibilityElement(children: .combine)
        case let .list(kind, title, items, _, _, _, _, _):
            VStack(alignment: .leading, spacing: 8) {
                heading(title == "Commitments to follow through" ? "Commitments" : title)
                listContents(kind: kind, items: items)
            }
        }
    }

    private func listContents(kind: String, items: [MessageResponseCard.BriefingCard.ListItem]) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            ForEach(Array(items.enumerated()), id: \.offset) { _, item in
                listRow(item)
            }
            if kind == "news", let cardID = card.newsDigestRatingID,
               let messageID = invitationRsvpMessageId, let model {
                SavedPulseRatingAction(question: "Was this Personal news section useful?") { choice in
                    try await model.pulseCardRating(messageId: messageID, cardId: cardID, choice: choice)
                }
                .id([messageID, cardID])
            }
        }
    }

    private func heading(_ text: String) -> some View {
        Text(text)
            .assistantTextStyle(.supporting)
            .fontWeight(.semibold)
            .foregroundStyle(AssistantTheme.inkMuted(for: colorScheme))
            .accessibilityAddTraits(.isHeader)
    }

    private func dayHeading(_ text: String) -> some View {
        Text(text)
            .assistantTextStyle(.title)
            .foregroundStyle(AssistantTheme.ink(for: colorScheme))
            .fixedSize(horizontal: false, vertical: true)
            .accessibilityAddTraits(.isHeader)
    }

    private func agenda(
        _ items: [MessageResponseCard.BriefingCard.AgendaItem],
        complete: Bool,
        omittedCount: Int?
    ) -> some View {
        var days: [String] = []
        for item in items where !days.contains(item.day) { days.append(item.day) }
        return VStack(alignment: .leading, spacing: 24) {
          if !days.isEmpty {
          VStack(alignment: .leading, spacing: 0) {
            ForEach(Array(days.enumerated()), id: \.element) { index, day in
                if index > 0 {
                    AssistantDivider(strong: true)
                        .eventRhythmFrame("legacy.day-divider:\(day)")
                        .padding(.horizontal, -24)
                        .padding(.vertical, 24)
                }
                VStack(alignment: .leading, spacing: 8) {
                    dayHeading(day)
                        .eventRhythmFrame("legacy.heading:\(day)")
                    let dayItems = items.filter { $0.day == day }
                    let allDay = dayItems.filter { BriefingAgendaLayout.isAllDay($0.time) }
                    VStack(alignment: .leading, spacing: 0) {
                        if !allDay.isEmpty {
                            heading("All day").padding(.bottom, 8)
                        }
                        ForEach(Array(BriefingAgendaLayout.ordered(dayItems).enumerated()), id: \.element.id) { index, item in
                            if index > 0 { eventDivider("legacy.divider:\(item.id)") }
                            agendaRow(item, hideAllDayLabel: BriefingAgendaLayout.isAllDay(item.time))
                        }
                    }
                }
                .eventRhythmFrame("legacy.group:\(day)")
            }
          }
          }
            AssistantInlineAddressMap(locations: items.map(\.location))
            if let omittedCount {
                Text("\(omittedCount) additional \(omittedCount == 1 ? "event is" : "events are") not shown.")
                    .font(.caption)
                    .foregroundStyle(AssistantTheme.inkMuted(for: colorScheme))
                    .fixedSize(horizontal: false, vertical: true)
            }
            if !complete {
                Text("Some calendars could not be read, so this may be incomplete.")
                    .font(.caption)
                    .foregroundStyle(AssistantTheme.inkMuted(for: colorScheme))
            }
        }
    }

    private func eventDivider(_ id: String) -> some View {
        AssistantDivider().opacity(0.5)
            .eventRhythmFrame(id)
            .padding(.horizontal, -24)
            .padding(.vertical, 24)
    }

    private func agendaRow(_ item: MessageResponseCard.BriefingCard.AgendaItem, hideAllDayLabel: Bool = false) -> some View {
        let timeLabel = card.agendaTimeLabel(for: item, ownerTimeZoneID: ownerTimeZoneID)
        return VStack(alignment: .leading, spacing: 8) {
            eventText(item, time: hideAllDayLabel ? BriefingAgendaLayout.displayedTime(timeLabel) : timeLabel, prefix: "legacy")
            if !item.calendarLinks.isEmpty || item.meetingLink != nil { calendarActions(item) }
        }
            .eventRhythmFrame("legacy.details:\(item.id)")
            .frame(maxWidth: .infinity, alignment: .leading)
            .eventRhythmFrame("legacy.row:\(item.id)")
            .accessibilityElement(children: .combine)
    }

    /// One text hierarchy for both briefing payloads. Server-formatted times,
    /// titles, locations and uncertainty remain intact and wrap independently.
    private func eventText(_ item: MessageResponseCard.BriefingCard.AgendaItem,
                           time: String, prefix: String) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            VStack(alignment: .leading, spacing: 4) {
                if !time.isEmpty {
                    Text(time).assistantTextStyle(.supporting)
                        .foregroundStyle(AssistantTheme.inkMuted(for: colorScheme))
                        .fixedSize(horizontal: false, vertical: true)
                        .eventRhythmClockText("\(prefix).time:\(item.id)", sourceText: time)
                        .eventRhythmFrame("\(prefix).time:\(item.id)")
                }
                Text(item.title).assistantTextStyle(.title)
                    .fixedSize(horizontal: false, vertical: true)
                    .eventRhythmClockText("\(prefix).title:\(item.id)", sourceText: item.title)
                    .eventRhythmFrame("\(prefix).title:\(item.id)")
            }
            if !item.location.isEmpty {
                AssistantLocationLink(location: item.location)
                .eventRhythmFrame("\(prefix).location:\(item.id)")
            }
            if !item.note.isEmpty {
              if item.flag == "conflict" {
                VStack(alignment: .leading, spacing: 8) {
                    Label("Calendar overlap", systemImage: "calendar.badge.exclamationmark")
                        .assistantTextStyle(.supporting).fontWeight(.semibold)
                        .foregroundStyle(AssistantTheme.warningInk(for: colorScheme))
                    Text(item.note).assistantTextStyle(.supporting)
                        .foregroundStyle(AssistantTheme.inkMuted(for: colorScheme))
                        .fixedSize(horizontal: false, vertical: true)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .assistantPanel(in: colorScheme)
                .eventRhythmFrame("\(prefix).note:\(item.id)")
              } else {
                HStack(alignment: .top, spacing: 8) {
                    Image(systemName: "sparkle")
                        .font(.system(size: 16))
                        .frame(width: 24, height: 24)
                        .accessibilityHidden(true)
                    Text(item.note).assistantTextStyle(.supporting)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .foregroundStyle(AssistantTheme.accent(for: colorScheme))
                .eventRhythmFrame("\(prefix).note:\(item.id)")
              }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func listRow(_ item: MessageResponseCard.BriefingCard.ListItem) -> some View {
        let details = VStack(alignment: .leading, spacing: 2) {
            let proposal = item.meta == "Suggestion" ? DailyBriefingLayout.Proposal(item.title) : nil
            Text(proposal?.subject ?? DailyBriefingLayout.title(item))
                .font(.subheadline.weight(.medium))
                .foregroundStyle(AssistantTheme.ink(for: colorScheme))
                .fixedSize(horizontal: false, vertical: true)
            if let proposal {
                Text(proposal.when).font(.subheadline)
                if !proposal.source.isEmpty {
                    Text(proposal.source).font(.caption).foregroundStyle(AssistantTheme.inkMuted(for: colorScheme))
                }
                Text(proposal.question).font(.subheadline.weight(.medium))
            }
            if !item.detail.isEmpty {
                Text(DailyBriefingLayout.detail(item.detail, pastDue: item.meta == "Past recorded due date"))
                    .font(.caption)
                    .foregroundStyle(AssistantTheme.inkMuted(for: colorScheme))
                    .fixedSize(horizontal: false, vertical: true)
            }
            if let sourceURL = item.sourceURL {
                Link(destination: sourceURL) {
                    Text(item.sourceLabel).font(.caption)
                        .frame(minWidth: 44, minHeight: 44, alignment: .leading)
                        .contentShape(Rectangle())
                }
            }
            if let messageId = invitationRsvpMessageId, let signalId = item.invitationRsvpSignalId {
                InvitationRsvpRow(messageId: messageId, signalId: signalId, openApprovals: openApprovals)
            }
            if let messageId = invitationRsvpMessageId, let model, let cardId = item.commitmentActionID,
               savedCommitmentActionCardIDs.contains(cardId) {
                SavedCommitmentCardAction(ownerTimeZone: ownerTimeZoneID.flatMap(TimeZone.init(identifier:))) { action in
                    try await model.savedCommitmentCard(messageId: messageId, cardId: cardId, action: action)
                }
                .id("\(messageId)/\(cardId)")
                if card.ordinaryCommitmentRatingIDs.contains(cardId) {
                    SavedPulseRatingAction { choice in
                        try await model.pulseCardRating(messageId: messageId, cardId: cardId, choice: choice)
                    }
                    .id(["rating", messageId, cardId])
                }
            }
            if let messageId = invitationRsvpMessageId, let model,
               let cardId = item.weeklyRenewalRatingID, card.weeklyRenewalRatingIDs.contains(cardId) {
                SavedPulseRatingAction { choice in
                    try await model.pulseCardRating(messageId: messageId, cardId: cardId, choice: choice)
                }
                .id(["renewal-rating", messageId, cardId])
            }
            if let messageId = invitationRsvpMessageId, let model,
               let cardId = item.weeklyReviewRatingID {
                SavedPulseRatingAction { choice in
                    try await model.pulseCardRating(messageId: messageId, cardId: cardId, choice: choice)
                }
                .id(["weekly-review-rating", messageId, cardId])
            }
            if let messageId = invitationRsvpMessageId, let model,
               let cardId = item.morningSourceRatingID, card.morningSourceRatingIDs.contains(cardId) {
                SavedPulseRatingAction { choice in
                    try await model.pulseCardRating(messageId: messageId, cardId: cardId, choice: choice)
                }
                .id(["morning-source-rating", messageId, cardId])
            }
            if let messageId = invitationRsvpMessageId, let model,
               let cardId = card.eveningWeatherRatingID(for: item, messageID: messageId) {
                SavedPulseRatingAction { choice in
                    try await model.pulseCardRating(messageId: messageId, cardId: cardId, choice: choice)
                }
                .id(["evening-weather-rating", messageId, cardId])
            }
        }
        let metadata = Text(item.meta)
            .font(.caption2.monospaced().weight(.semibold))
            .foregroundStyle(AssistantTheme.inkMuted(for: colorScheme))
            .fixedSize(horizontal: false, vertical: true)
            .padding(.horizontal, 6)
            .padding(.vertical, 3)
            .background(
                AssistantTheme.sunken(for: colorScheme),
                in: RoundedRectangle(cornerRadius: AssistantTheme.controlCornerRadius, style: .continuous)
            )
        return Group {
            if item.meta.isEmpty || item.meta == "Suggestion" || item.meta == "Open commitment" {
                details
            } else if stacksRows || item.meta == "Past recorded due date" {
                VStack(alignment: .leading, spacing: 6) {
                    details
                    metadata
                }
            } else {
                ViewThatFits(in: .horizontal) {
                    HStack(alignment: .firstTextBaseline, spacing: 10) {
                        details
                        Spacer(minLength: 0)
                        metadata.fixedSize()
                    }
                    VStack(alignment: .leading, spacing: 6) {
                        details
                        metadata
                    }
                }
            }
        }
        .accessibilityElement(children: item.weeklyReviewRatingID != nil || item.morningSourceRatingID != nil ? .contain : .combine)
    }

    private func symbolName(_ symbol: String) -> String {
        switch symbol {
        case "thunderstorm": "cloud.bolt.rain.fill"
        case "snow": "cloud.snow.fill"
        case "sleet": "cloud.sleet.fill"
        case "drizzle": "cloud.drizzle.fill"
        case "rain": "cloud.rain.fill"
        case "fog": "cloud.fog.fill"
        case "partly-cloudy": "cloud.sun.fill"
        case "cloudy", "cloud": "cloud.fill"
        default: "sun.max.fill"
        }
    }
}

#if DEBUG
/// Observe the original native layout only during the opt-in event review.
/// Public CharacterIndex values do not provide a String/Unicode terminal map.
private struct EventRhythmClockTextRenderer: TextRenderer {
    let id: String
    let sourceText: String
    let report: @Sendable (String, EventRhythmTextSample) -> Void

    func draw(layout: Text.Layout, in context: inout GraphicsContext) {
        // The public SDK draws Line/Run/RunSlice, not a complete Text.Layout.
        // Forward every original line without changing its layout or graphics state.
        for line in layout { context.draw(line) }
        report(id, .init(sourceText: sourceText, isTruncated: layout.isTruncated,
                         lineBounds: layout.map { $0.typographicBounds.rect },
                         runBounds: layout.flatMap { line in line.map { $0.typographicBounds.rect } }))
    }
}
private struct EventRhythmClockTextReview: ViewModifier {
    let id: String
    let sourceText: String
    @Environment(\.eventRhythmReview) private var review

    @ViewBuilder func body(content: Content) -> some View {
        if let review {
            content.textRenderer(EventRhythmClockTextRenderer(id: id, sourceText: sourceText, report: review.reportText))
        } else {
            content
        }
    }
}
#endif
private extension View {
    @ViewBuilder func eventRhythmClockText(_ id: String, sourceText: String) -> some View {
#if DEBUG
        modifier(EventRhythmClockTextReview(id: id, sourceText: sourceText))
#else
        self
#endif
    }
}

struct InvitationRsvpRow: View {
    @Environment(AppModel.self) private var model: AppModel?
    let messageId: String
    let signalId: String
    let openApprovals: (() -> Void)?
    @State private var status: InvitationRsvpReadback?
    @State private var showingChoices = false
    @State private var busy = false
    @State private var error = false

    private var statusText: String? {
        switch status?.status {
        case "preparing": "Preparing approval…"
        case "approval_pending": "Awaiting approval"
        case "not_approved": "Reply was not approved"
        case "accepted": "Accepted"
        case "declined": "Declined"
        case "sent": "Reply submitted. Invitation status is unconfirmed."
        case "unconfirmed": "Reply status could not be confirmed."
        case "unavailable": "An RSVP action is unavailable. You can review the invitation."
        default: nil
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            if status?.status == "provider_available", let raw = status?.providerRsvpURL,
               raw.range(of: #"^https://calendar\.google\.com/calendar/event\?eid=[A-Za-z0-9_-]{8,512}$"#, options: .regularExpression) != nil,
               let url = URL(string: raw) {
                Link("Open RSVP in Google Calendar", destination: url)
                    .frame(minWidth: 44, minHeight: 44, alignment: .leading)
            }
            if status?.status == "available" {
                Button("Review RSVP") { showingChoices = true }
                    .frame(minWidth: 44, minHeight: 44)
            }
            if let status, !["available", "provider_available"].contains(status.status) {
                Text("From \(status.mailbox) to \(status.organizer) · Gmail thread \(status.threadId)")
                if let choice = status.choice { Text("Choice · \(choice)") }
                if let approval = status.approval {
                    Button("Approval \(approval.shortCode) · \(approval.status)") { openApprovals?() }
                        .frame(minWidth: 44, minHeight: 44)
                }
                if let receipt = status.receipt { Text("Gmail receipt \(receipt.messageId)") }
            }
            if let statusText { Text(statusText) }
            if error { Text("RSVP status could not be confirmed.") }
        }
        .font(.caption)
        .task(id: busy) {
            guard !busy else { return }
            repeat {
                guard let value = await model?.invitationRsvp(messageId: messageId, signalId: signalId) else { return }
                status = value
                guard ["preparing", "approval_pending"].contains(value.status) else { return }
                do { try await Task.sleep(for: .seconds(2.5)) } catch { return }
            } while !Task.isCancelled
        }
        .confirmationDialog("Review RSVP", isPresented: $showingChoices, titleVisibility: .visible) {
            Button("Accept") { review("accepted") }
            Button("Decline") { review("declined") }
            Button("Cancel", role: .cancel) {}
        } message: {
            if let status {
                Text("From \(status.mailbox) to \(status.organizer) · Gmail thread \(status.threadId). The reply requires approval.")
            }
        }
    }

    private func review(_ choice: String) {
        guard !busy else { return }
        busy = true
        error = false
        Task {
            defer { busy = false }
            let saved = await model?.invitationRsvp(messageId: messageId, signalId: signalId, choice: choice)
            if let saved { status = saved }
            else { error = true }
        }
    }
}
