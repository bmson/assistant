import ActivityKit
import Foundation

enum AssistantActivityTone: String, Codable, Hashable, Sendable {
    case thinking
    case working
    case waiting
    case done
    case failed
}

struct AssistantThought: Codable, Hashable, Sendable {
    let label: String
    let tone: AssistantActivityTone

    static let thinking = Self(label: "Thinking", tone: .thinking)
    static let replying = Self(label: "Replying", tone: .working)
    static let startingWork = Self(label: "Starting the work", tone: .working)
    static let backgroundWork = Self(label: "Working in the background", tone: .working)
    static let needsYou = Self(label: "Needs you", tone: .waiting)
    static let replyUnavailable = Self(label: "Reply not available", tone: .waiting)
    static let finished = Self(label: "Finished", tone: .done)
    static let stopped = Self(label: "Task stopped", tone: .failed)
    /// A turn the owner ended from the composer, as distinct from one that
    /// failed on its own. Same tone — the turn produced no result either way —
    /// but it should not tell them to open an app they are already looking at.
    static let stoppedByYou = Self(label: "Stopped", tone: .failed)

    var systemDisplayLabel: String {
        switch self {
        case .thinking, .replying, .startingWork, .backgroundWork, .needsYou, .replyUnavailable,
             .finished, .stopped, .stoppedByYou:
            return label
        default:
            switch tone {
            case .thinking: return Self.thinking.label
            case .working: return "Working"
            case .waiting: return Self.needsYou.label
            case .done: return Self.finished.label
            case .failed: return Self.stopped.label
            }
        }
    }

    func systemDisplayDetail(proposed detail: String) -> String {
        switch tone {
        case .thinking:
            return "Preparing a response"
        case .waiting:
            if self == .replyUnavailable {
                return "This task is marked complete, but its reply has not appeared yet."
            }
            if detail == "This task needs attention. Open the chat for details." { return detail }
            return "A decision is ready to review"
        case .done:
            return "Your result is ready"
        case .failed:
            if self == .stoppedByYou { return "You stopped this turn" }
            if self == .stopped, detail == "Task cancelled; external effects are not reversed" {
                return detail
            }
            return "Open Assistant for details"
        case .working:
            if detail.range(of: #"\AStep [0-9]{1,3}\z"#, options: .regularExpression) != nil {
                return detail
            }
            if self == .replying { return "Writing a response" }
            if self == .backgroundWork { return "Continuing in the background" }
            return "Working on your request"
        }
    }
}

struct AssistantActivityAttributes: ActivityAttributes {
    struct ContentState: Codable, Hashable {
        let thought: AssistantThought
        let detail: String
        let pendingCount: Int
        let updatedAt: Date

        // Restored ActivityKit content reaches the extension without another app-side update.
        var systemDisplayLabel: String { thought.systemDisplayLabel }
        var systemDisplayDetail: String { thought.systemDisplayDetail(proposed: detail) }
    }

    let agentName: String
    let startedAt: Date
}
