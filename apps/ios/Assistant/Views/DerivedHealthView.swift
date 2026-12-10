#if DEBUG
import SwiftUI

enum DerivedHealthKind: String, CaseIterable, Codable, Identifiable {
    case sleepWake, steps, workouts
    var id: Self { self }

    var title: String {
        switch self {
        case .sleepWake: "Sleep & wake"
        case .steps: "Steps"
        case .workouts: "Workouts"
        }
    }

    var disclosure: String {
        switch self {
        case .sleepWake: "Shares daily sleep and wake times and minutes asleep, when available."
        case .steps: "Shares a daily step count."
        case .workouts: "Shares a daily workout count and total minutes."
        }
    }
}

struct DerivedHealthSummary: Codable, Equatable {
    var kind: DerivedHealthKind
    var count: Int?
    var minutes: Int?
    var sleepStartMinute: Int?
    var sleepEndMinute: Int?
    var asleepMinutes: Int?
    var wakeMinute: Int?

    private enum CodingKeys: String, CodingKey {
        case kind, count, minutes, sleepStartMinute, sleepEndMinute, asleepMinutes, wakeMinute
    }

    func encode(to encoder: Encoder) throws {
        var values = encoder.container(keyedBy: CodingKeys.self)
        try values.encode(kind, forKey: .kind)
        switch kind {
        case .sleepWake:
            try values.encode(sleepStartMinute, forKey: .sleepStartMinute)
            try values.encode(sleepEndMinute, forKey: .sleepEndMinute)
            try values.encode(asleepMinutes, forKey: .asleepMinutes)
            try values.encode(wakeMinute, forKey: .wakeMinute)
        case .steps:
            try values.encode(count, forKey: .count)
        case .workouts:
            try values.encode(count, forKey: .count)
            try values.encode(minutes, forKey: .minutes)
        }
    }

    static func example(_ kind: DerivedHealthKind) -> Self {
        switch kind {
        case .sleepWake:
            let start = 23 * 60
            let end = 7 * 60
            let awakeIntervals = [20, 40]
            let asleep = (24 * 60 - start) + end - awakeIntervals.reduce(0, +)
            return Self(kind: kind, sleepStartMinute: start, sleepEndMinute: end, asleepMinutes: asleep)
        case .steps:
            return Self(kind: kind, count: [0, 0, 0].reduce(0, +))
        case .workouts:
            let durations = [15, 20]
            return Self(kind: kind, count: durations.count, minutes: durations.reduce(0, +))
        }
    }

    var displayValues: [String] {
        func time(_ minute: Int) -> String {
            Date(timeIntervalSince1970: TimeInterval(minute * 60)).formatted(
                Date.FormatStyle(date: .omitted, time: .shortened, timeZone: TimeZone(secondsFromGMT: 0)!)
            )
        }

        switch kind {
        case .sleepWake:
            return [
                sleepStartMinute.map { "Sleep start \(time($0))" },
                sleepEndMinute.map { "Sleep end \(time($0))" },
                asleepMinutes.map { "\($0) min asleep" },
                wakeMinute.map { "Wake time \(time($0))" } ?? "Wake time unavailable"
            ].compactMap { $0 }
        case .steps:
            return count.map { ["\($0) steps"] } ?? []
        case .workouts:
            guard let count, let minutes else { return [] }
            return ["\(count) workouts · \(minutes) min"]
        }
    }
}

struct DerivedHealthRead: Decodable {
    struct Entry: Decodable {
        let date: String
        let expiresAt: String
        let summary: DerivedHealthSummary
    }

    struct Kind: Decodable, Identifiable {
        let kind: DerivedHealthKind
        let enabled: Bool
        let operationId: String?
        let revision: String?
        let latest: Entry?
        var id: DerivedHealthKind { kind }
    }

    let ownerId: String
    let scope: String
    let timeZone: String
    let revision: String?
    let kinds: [Kind]

    func command(kind: DerivedHealthKind, enabled: Bool, operation: String, cancelling: String?) -> DerivedHealthConsent {
        DerivedHealthConsent(ownerId: ownerId, scope: scope, revision: revision, operationId: operation,
                             cancelOperationId: cancelling, kind: kind, enabled: enabled)
    }

    func sample(for kind: Kind, now: Date = .now) -> DerivedHealthUpload? {
        guard kind.enabled, let revision = kind.revision, let zone = TimeZone(identifier: timeZone) else { return nil }
        let calendar = Calendar(identifier: .iso8601)
        let parts = calendar.dateComponents(in: zone, from: now)
        guard let year = parts.year, let month = parts.month, let day = parts.day else { return nil }
        let date = String(format: "%04d-%02d-%02d", year, month, day)
        return DerivedHealthUpload(ownerId: ownerId, scope: scope, revision: revision, date: date,
                                   summary: .example(kind.kind))
    }
}

struct DerivedHealthConsent: Encodable {
    let ownerId: String
    let scope: String
    let revision: String?
    let operationId: String
    let cancelOperationId: String?
    let kind: DerivedHealthKind
    let enabled: Bool

    private enum CodingKeys: String, CodingKey { case ownerId, scope, revision, operationId, cancelOperationId, kind, enabled }

    func encode(to encoder: Encoder) throws {
        var values = encoder.container(keyedBy: CodingKeys.self)
        try values.encode(ownerId, forKey: .ownerId)
        try values.encode(scope, forKey: .scope)
        try values.encode(revision, forKey: .revision)
        try values.encode(operationId, forKey: .operationId)
        try values.encodeIfPresent(cancelOperationId, forKey: .cancelOperationId)
        try values.encode(kind, forKey: .kind)
        try values.encode(enabled, forKey: .enabled)
    }
}

struct DerivedHealthConsentReceipt: Decodable {
    let operationId: String
    let revision: String
}

struct DerivedHealthUpload: Encodable {
    let ownerId: String
    let scope: String
    let revision: String
    let date: String
    let summary: DerivedHealthSummary
}

struct DerivedHealthUploadReceipt: Decodable { let saved: Bool }

@MainActor
struct DerivedHealthView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.scenePhase) private var scenePhase
    @State private var readback: DerivedHealthRead?
    @State private var confirmation: DerivedHealthKind?
    @State private var pending: [DerivedHealthKind: DerivedHealthConsent] = [:]
    @State private var changing = false
    @State private var uploading: DerivedHealthKind?
    @State private var error: String?
    @State private var requestVersion = 0

    var body: some View {
        AssistantSettingsList {
            Section {
                Text("This preview uses sample data made on this iPhone. Shared summaries expire within 30 days.")
                    .foregroundStyle(.secondary)
                if let error { AssistantInlineFailure(message: error) }
                if let readback {
                    ForEach(readback.kinds) { item in
                        Section {
                            Text(status(for: item))
                                .accessibilityIdentifier("health-status-\(item.kind.rawValue)")
                            if pending[item.kind] == nil, let entry = item.latest {
                                Text(entry.date).foregroundStyle(.secondary)
                                ForEach(entry.summary.displayValues, id: \.self) { Text($0) }
                            }
                            if item.enabled && pending[item.kind] == nil {
                                Button("Send sample") { Task { await publish(item) } }
                                    .frame(minHeight: 44)
                                    .disabled(changing || uploading != nil)
                            }
                            if item.enabled || pending[item.kind] != nil {
                                Button("Stop sharing", role: .destructive) {
                                    Task { await change(item.kind, enabled: false) }
                                }
                                .frame(minHeight: 44)
                                .disabled(changing)
                            } else {
                                Button("Share \(item.kind.title)") { confirmation = item.kind }
                                    .frame(minHeight: 44)
                                    .disabled(changing)
                            }
                        } header: { Text(item.kind.title) }
                    }
                } else if error == nil {
                    ProgressView("Checking sharing")
                }
            }
        }
        .navigationTitle("Health summaries")
        .refreshable { await refresh() }
        .task { await refresh() }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active { Task { await refresh() } }
        }
        .alert("Share \(confirmation?.title ?? "summary")?", isPresented: Binding(
            get: { confirmation != nil }, set: { if !$0 { confirmation = nil } }
        ), presenting: confirmation) { kind in
            Button("Share") { Task { await change(kind, enabled: true) } }
            Button("Cancel", role: .cancel) {}
        } message: { kind in
            Text("\(kind.disclosure) Sample summaries stay on your assistant server for up to 30 days. You can stop sharing anytime.")
        }
    }

    private func status(for item: DerivedHealthRead.Kind) -> String {
        if let command = pending[item.kind] {
            return command.enabled ? "Sharing change unconfirmed" : "Uploads paused · removal pending"
        }
        if !item.enabled { return "Off" }
        return item.latest == nil ? "No summary available" : "Sharing"
    }

    private func refresh() async {
        guard !changing else { return }
        requestVersion += 1
        let version = requestVersion
        do {
            let fresh = try await model.readDerivedHealth()
            guard requestVersion == version else { return }
            apply(fresh)
            error = nil
        } catch {
            guard requestVersion == version else { return }
            readback = nil
            if case APIError.unauthorized = error {
                self.error = "Sign in again and pair this iPhone before sharing health summaries."
            } else {
                self.error = "Couldn’t verify sharing. Pull to refresh."
            }
        }
    }

    private func apply(_ fresh: DerivedHealthRead) {
        readback = fresh
        for item in fresh.kinds {
            if let command = pending[item.kind],
               command.scope != fresh.scope || (command.operationId == item.operationId && command.enabled == item.enabled) {
                pending[item.kind] = nil
            }
        }
    }

    private func change(_ kind: DerivedHealthKind, enabled: Bool) async {
        guard let readback, !changing else { return }
        let outstanding = pending[kind]
        let command = readback.command(kind: kind, enabled: enabled, operation: UUID().uuidString.lowercased(),
                                       cancelling: outstanding?.enabled == true ? outstanding?.operationId : nil)
        pending[kind] = command
        changing = true
        requestVersion += 1
        defer { changing = false }
        do {
            let result = try await model.changeDerivedHealth(command)
            apply(result.readback)
            let entry = result.readback.kinds.first { $0.kind == kind }
            guard entry?.operationId == command.operationId,
                  entry?.enabled == enabled,
                  result.receipt.map({ $0.operationId == command.operationId && $0.revision == entry?.revision }) ?? true else {
                self.error = "Couldn’t confirm that sharing change."
                return
            }
            error = nil
        } catch {
            self.error = "Couldn’t confirm that sharing change. Pull to refresh."
        }
    }

    private func publish(_ item: DerivedHealthRead.Kind) async {
        guard let command = readback?.sample(for: item), uploading == nil, !changing,
              pending[item.kind] == nil else { return }
        uploading = item.kind
        let version = requestVersion
        defer { uploading = nil }
        do {
            try await model.uploadDerivedHealth(command)
            guard requestVersion == version else { return }
            await refresh()
        } catch {
            guard requestVersion == version else { return }
            self.error = "Couldn’t confirm the sample was saved."
        }
    }
}
#endif
