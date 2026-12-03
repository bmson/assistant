import SwiftUI

/// A fresh read for the installation owner's civil day.
struct TodayView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.scenePhase) private var scenePhase
    @State private var day: TodayResponse?
    @State private var unavailable = false
    @State private var requestID = UUID()
    @State private var refreshAt: Date?

    var body: some View {
        List {
            if let day, let zone = TimeZone(identifier: day.timeZone) {
                Section {
                    Text(dateLabel(day.day, zone: zone)).font(.headline)
                    Text(day.timeZone.replacingOccurrences(of: "_", with: " "))
                        .foregroundStyle(.secondary)
                }
                daySection("Selected Google calendars", source: day.googleCalendar, empty: "No events today.") { item in
                    event(item, zone: zone)
                }
                daySection("Shared iPhone calendars", source: day.phoneCalendar, empty: "No events today.") { item in
                    event(item, zone: zone)
                }
                daySection("Occasions", source: day.occasions, empty: "No confirmed occasions today.") { item in
                    row(item.label.isEmpty ? item.kind.sentenceCaseIdentifier : item.label, detail: item.contactName)
                }
                daySection("Commitments due today", source: day.commitments, empty: "No open commitments due today.") { item in
                    row(item.title, detail: [Self.timeLabel(item.dueAt, zone: zone), item.nextAction]
                        .filter { !$0.isEmpty }.joined(separator: " · "))
                }
            } else if unavailable {
                Text("Today is unavailable.")
                Button("Try again") { Task { await load() } }
            } else {
                ProgressView("Loading today")
            }
        }
        .navigationTitle("Today")
        .navigationBarTitleDisplayMode(.inline)
        .assistantSubmenuChrome()
        .refreshable { await load() }
        .task(id: scenePhase) {
            if scenePhase == .active { await load() }
        }
        .task(id: scenePhase == .active ? refreshAt : nil) {
            guard scenePhase == .active, let next = refreshAt else { return }
            do { try await Task.sleep(for: .seconds(max(0, next.timeIntervalSinceNow))) }
            catch { return }
            await load()
        }
    }

    private func load() async {
        let token = UUID()
        requestID = token
        day = nil
        unavailable = false
        do {
            let fresh = try await model.loadToday()
            guard requestID == token, !Task.isCancelled else { return }
            guard TimeZone(identifier: fresh.timeZone) != nil,
                  let generatedAt = fresh.generatedAt.assistantDate,
                  let next = fresh.nextRefreshAt.assistantDate, next > generatedAt else {
                throw APIError.invalidResponse
            }
            day = fresh
            refreshAt = Date.now.addingTimeInterval(next.timeIntervalSince(generatedAt))
        } catch {
            if requestID == token, !Task.isCancelled {
                refreshAt = nil
                unavailable = true
            }
        }
    }

    private func daySection<Item: Decodable & Sendable & Identifiable, Row: View>(
        _ title: String, source: TodayResponse.Source<Item>, empty: String,
        @ViewBuilder content: @escaping (Item) -> Row
    ) -> some View {
        Section(title) {
            switch source.state {
            case .complete:
                if source.rows.isEmpty { Text(empty) }
            case .partial:
                Text("Some results are missing.").foregroundStyle(.secondary)
            case .unavailable:
                Text("This source is unavailable.").foregroundStyle(.secondary)
            case .notConfigured:
                Text("No calendars are selected for this source.").foregroundStyle(.secondary)
            }
            ForEach(source.rows, content: content)
        }
    }

    private func event(_ item: TodayResponse.CalendarItem, zone: TimeZone) -> some View {
        let when = item.allDay ? "All day"
            : "\(Self.timeLabel(item.start, zone: zone)) – \(Self.timeLabel(item.end, zone: zone))"
        return row(item.title, detail: "\(when) · \(item.calendar)")
    }

    private func row(_ title: String, detail: String) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(title)
            if !detail.isEmpty {
                Text(detail).font(.subheadline).foregroundStyle(.secondary)
            }
        }
    }

    static func timeLabel(_ instant: String, zone: TimeZone) -> String {
        guard let date = ISO8601DateFormatter.flexible(instant) else { return "Time unavailable" }
        var style = Date.FormatStyle(date: .omitted, time: .shortened)
        style.timeZone = zone
        let time = date.formatted(style)
        return zone.abbreviation(for: date).map { "\(time) \($0)" } ?? time
    }

    private func dateLabel(_ civilDay: String, zone: TimeZone) -> String {
        let parser = DateFormatter()
        parser.locale = Locale(identifier: "en_US_POSIX")
        parser.timeZone = zone
        parser.dateFormat = "yyyy-MM-dd"
        guard let date = parser.date(from: civilDay) else { return civilDay }
        var style = Date.FormatStyle(date: .complete, time: .omitted)
        style.timeZone = zone
        return date.formatted(style)
    }
}
