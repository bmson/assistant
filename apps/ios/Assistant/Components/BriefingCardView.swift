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

    static func preview(_ items: [Card.AgendaItem]) -> [Card.AgendaItem] {
        // Keep the server's order. A schedule conflict or uncertain time
        // should never disappear simply because it is later in the day.
        items.enumerated().compactMap { index, item in
            index < 2 || !item.flag.isEmpty || !item.note.isEmpty ? item : nil
        }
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
            optional = { $0.meta == "Open commitment" && $0.detail.hasPrefix("Still open in your records; no update for at least ") }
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

/// The daily briefing: its one-line lead, then short labelled sections — the
/// schedule by day, the weather in one line, and lists for what needs the
/// owner. Older agenda rows without a card zone use the configured owner zone.
struct BriefingCardView: View {
    let card: MessageResponseCard.BriefingCard
    private let invitationRsvpMessageId: String?
    private let openApprovals: (() -> Void)?
    private let savedCommitmentActionCardIDs: Set<String>

    @Environment(AppModel.self) private var model: AppModel?
    @State private var expandedSections: Set<Int> = []
    @State private var showsFullLead = false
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
            } else if !card.isWeeklyReview && card.id.hasPrefix("briefing-") {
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

    // Keep saved rows and their actions intact. Only the ordinary daily card
    // uses the compact view, never the dedicated agenda or a weekly review.
    private var dailyBody: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .center, spacing: 10) {
                Image(systemName: "sun.max.fill")
                    .font(.title3)
                    .foregroundStyle(AssistantTheme.accent(for: colorScheme))
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 2) {
                    Text("Daily briefing").font(.headline).accessibilityAddTraits(.isHeader)
                    if !card.date.isEmpty {
                        Text(card.date).font(.subheadline).foregroundStyle(AssistantTheme.inkMuted(for: colorScheme))
                    }
                }
            }
            .padding(.bottom, 12)
            if !card.lead.isEmpty {
                if card.lead.count > 130 || card.lead.contains("\n") {
                    Button { showsFullLead.toggle() } label: {
                        HStack(alignment: .firstTextBaseline, spacing: 8) {
                            Text(card.lead)
                                .lineLimit(showsFullLead ? nil : 3)
                                .fixedSize(horizontal: false, vertical: true)
                                .frame(maxWidth: .infinity, alignment: .leading)
                            dailyChevron(showsFullLead)
                        }
                        .frame(minHeight: 44)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityValue(showsFullLead ? "Expanded" : "Collapsed")
                    .accessibilityHint(showsFullLead ? "Collapse summary" : "Read full summary")
                    .padding(.bottom, 12)
                } else {
                    Text(card.lead).fixedSize(horizontal: false, vertical: true).padding(.bottom, 12)
                }
            }
            householdCalendarLink
            ForEach(Array(card.sections.enumerated()), id: \.offset) { index, section in
                AssistantDivider()
                dailySection(section, index: index)
            }
        }
        .foregroundStyle(AssistantTheme.ink(for: colorScheme))
        .padding(.bottom, card.sections.isEmpty ? 0 : -10)
        .accessibilityElement(children: .contain)
    }

    private func dailyChevron(_ expanded: Bool) -> some View {
        Image(systemName: expanded ? "chevron.up" : "chevron.down")
            .font(.caption.weight(.semibold))
            .foregroundStyle(AssistantTheme.inkMuted(for: colorScheme))
            .accessibilityHidden(true)
    }

    private func dailyToggle(_ title: String, icon: String, count: Int? = nil, index: Int) -> some View {
        let expanded = expandedSections.contains(index)
        return Button {
            if expanded { expandedSections.remove(index) } else { expandedSections.insert(index) }
        } label: {
            HStack(spacing: 10) {
                if !stacksRows {
                    Image(systemName: icon)
                        .font(.subheadline)
                        .frame(minWidth: 20)
                        .foregroundStyle(AssistantTheme.accent(for: colorScheme))
                        .accessibilityHidden(true)
                }
                Text(title).font(.subheadline.weight(.semibold))
                    .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 0)
                if let count {
                    Text(count, format: .number).font(.subheadline.monospacedDigit())
                        .foregroundStyle(AssistantTheme.inkMuted(for: colorScheme))
                }
                dailyChevron(expanded)
            }
            .padding(.vertical, stacksRows ? 10 : 0)
            .frame(maxWidth: .infinity, minHeight: 48, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityValue(expanded ? "Expanded" : "Collapsed")
        .accessibilityIdentifier("assistant.briefing.section.\(index)")
    }

    @ViewBuilder
    private func dailySection(_ section: MessageResponseCard.BriefingCard.Section, index: Int) -> some View {
        let expanded = expandedSections.contains(index)
        switch section {
        case let .agenda(_, complete, omitted, items):
            dailyToggle("Schedule", icon: "calendar", count: items.count, index: index)
            if expanded {
                agenda(items, complete: complete, omittedCount: omitted).padding(.bottom, 16)
            } else {
                let preview = DailyBriefingLayout.preview(items)
                VStack(alignment: .leading, spacing: 10) {
                    ForEach(preview) { item in
                        let time = card.agendaTimeLabel(for: item, ownerTimeZoneID: ownerTimeZoneID)
                        VStack(alignment: .leading, spacing: 2) {
                            Text([item.day, time].filter { !$0.isEmpty }.joined(separator: " · "))
                                .font(.caption.monospacedDigit())
                                .foregroundStyle(AssistantTheme.inkMuted(for: colorScheme))
                            Text(item.title).font(.subheadline.weight(.medium))
                            if item.flag == "conflict" {
                                Label("Schedule conflict", systemImage: "exclamationmark.triangle")
                                    .font(.caption.weight(.semibold))
                            }
                            if !item.note.isEmpty { Text(item.note).font(.caption) }
                        }
                        .fixedSize(horizontal: false, vertical: true)
                        .accessibilityElement(children: .combine)
                    }
                    if let omitted {
                        Text("\(omitted) additional \(omitted == 1 ? "event is" : "events are") not shown.").font(.caption)
                    }
                    if !complete { Text("Some calendars could not be read, so this may be incomplete.").font(.caption) }
                }
                .padding(.bottom, 14)
            }
        case let .weather(_, location, temperature, condition, symbol, detail):
            let headline = [temperature, condition].filter { !$0.isEmpty }.joined(separator: " · ")
            let extra = [detail, location].filter { !$0.isEmpty }.joined(separator: " · ")
            if extra.isEmpty {
                Label(headline, systemImage: symbolName(symbol)).font(.subheadline).padding(.vertical, 12)
            } else {
                dailyToggle(headline, icon: symbolName(symbol), index: index)
                if expanded {
                    Text(extra).font(.subheadline).foregroundStyle(AssistantTheme.inkMuted(for: colorScheme))
                        .padding(.bottom, 14)
                }
            }
        case let .list(kind, title, items, _, _, _, _, _):
            let rows = DailyBriefingLayout.split(kind: kind, title: title, items: items)
            if !rows.visible.isEmpty {
                VStack(alignment: .leading, spacing: 8) {
                    heading(title)
                    listContents(kind: kind, items: rows.visible)
                }
                .padding(.vertical, 14)
            }
            if let group = rows.label {
                if !rows.visible.isEmpty { AssistantDivider() }
                dailyToggle(group.title, icon: group.icon, count: group.count, index: index)
                if expanded {
                    listContents(kind: kind, items: rows.hidden).padding(.bottom, 14)
                }
            }
        }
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
                heading(title)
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
            Text(item.title)
                .font(.subheadline.weight(.medium))
                .foregroundStyle(AssistantTheme.ink(for: colorScheme))
                .fixedSize(horizontal: false, vertical: true)
            if !item.detail.isEmpty {
                Text(item.detail)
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
            if item.meta.isEmpty {
                details
            } else if stacksRows {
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
