import SwiftUI

struct ConnectionCredential: Equatable {
    let serverURL: String
    let token: String

    init(serverURL: String, token: String) {
        let trimmed = serverURL.trimmingCharacters(in: .whitespacesAndNewlines)
        if var components = URLComponents(string: trimmed),
           let scheme = components.scheme?.lowercased(), let host = components.host?.lowercased() {
            components.scheme = scheme
            components.host = host
            let path = components.path.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
            components.path = path.isEmpty ? "" : "/" + path
            if (scheme == "https" && components.port == 443) || (scheme == "http" && components.port == 80) {
                components.port = nil
            }
            self.serverURL = (components.url?.absoluteString ?? trimmed).trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        } else {
            self.serverURL = trimmed
        }
        self.token = token.trimmingCharacters(in: .whitespacesAndNewlines)
    }
}

enum ConnectionSubmissionGuard {
    static func allows(serverURL: String, token: String, rejectedCredential: ConnectionCredential?, connecting: Bool) -> Bool {
        let credential = ConnectionCredential(serverURL: serverURL, token: token)
        return !connecting && !serverURL.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && credential != rejectedCredential
            && !(credential.serverURL == rejectedCredential?.serverURL && credential.token.isEmpty)
    }
}

struct ConnectionRejection {
    private(set) var credential: ConnectionCredential?

    mutating func recordFailure(for attempted: ConnectionCredential) { credential = attempted }
    mutating func clear() { credential = nil }
}

struct ConnectionView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var colorScheme
    let isOnboarding: Bool
    let showsDoneButton: Bool

    @State private var serverURL = ""
    @State private var token = ""
    @State private var rejection = ConnectionRejection()
    @State private var connecting = false
    @State private var connectionSuccessFeedback = 0
    @State private var connectionErrorFeedback = 0
    @FocusState private var focusedField: ConnectionField?

    init(isOnboarding: Bool, showsDoneButton: Bool = false) {
        self.isOnboarding = isOnboarding
        self.showsDoneButton = showsDoneButton
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 24) {
                AssistantGroupedSection(padded: false) {
                  Text(isOnboarding ? "Connect your assistant" : "Assistant server")
                    .assistantTextStyle(.title)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(24)
                    .overlay(alignment: .bottom) { AssistantDivider(strong: true) }
                    .accessibilityAddTraits(.isHeader)
#if DEBUG
                    .onConnectionGeometry(.heading)
#endif
                  VStack(alignment: .leading, spacing: 24) {
                    Text(isOnboarding
                         ? "Use your assistant on iPhone. Connect to the server you control."
                         : "On your assistant’s website, open Settings → Mobile app to find the server address and create a mobile access key.")
                        .assistantTextStyle(.supporting)
                        .foregroundStyle(AssistantTheme.inkMuted(for: colorScheme))

                    AssistantField("Assistant server") {
                            AssistantTextField("https://assistant.example.com", text: $serverURL)
                                .textContentType(.URL)
                                .keyboardType(.URL)
                                .textInputAutocapitalization(.never)
                                .autocorrectionDisabled()
                                .submitLabel(.next)
                                .focused($focusedField, equals: .server)
                                .onSubmit { focusedField = .token }
                    }
#if DEBUG
                    .onConnectionGeometry(.serverField)
#endif

                    VStack(alignment: .leading, spacing: 7) {
                        AssistantField("Mobile access key", error: keyIsRejected ? "The key wasn’t accepted. Enter a new key to continue." : nil) {
                          HStack(spacing: 8) {
                            AssistantSecureField("Paste your access key", text: $token)
                                .textContentType(.password)
                                .textInputAutocapitalization(.never)
                                .autocorrectionDisabled()
                                .submitLabel(.go)
                                .focused($focusedField, equals: .token)
                                .onSubmit(connect)
                            if keyIsRejected {
                                Image(systemName: "exclamationmark.triangle")
                                    .foregroundStyle(AssistantTheme.fieldErrorBorder)
                                    .accessibilityHidden(true)
                            }
                          }
                        }
#if DEBUG
                        .onConnectionGeometry(.keyField)
#endif
                        if !isOnboarding {
                            Text("Stored securely in this iPhone’s Keychain.")
                                .assistantTextStyle(.caption)
                                .foregroundStyle(AssistantTheme.inkMuted(for: colorScheme))
                        }
                    }
                  }
                  .padding(24)
                  AssistantDivider()
                  VStack(alignment: .leading, spacing: 12) {
                  Button(action: connect) {
                      HStack {
                          if connecting { ProgressView().tint(.white) }
                          Text(connecting ? "Connecting…" : "Save and connect")
                      }
                  }
                  .buttonStyle(AssistantActionButtonStyle(kind: .primary, fillsWidth: true, minimumHeight: 44))
                  .tint(AssistantTheme.accent(for: colorScheme))
                  .disabled(!canConnect)
#if DEBUG
                  .onConnectionGeometry(.primary)
#endif
                  if isOnboarding {
                      Text("On your assistant’s website, open Settings → Mobile app to find the server address and create a mobile access key. The key is stored securely in this iPhone’s Keychain.")
                          .assistantTextStyle(.supporting)
                          .foregroundStyle(AssistantTheme.inkMuted(for: colorScheme))
                  }
                  }
                  .padding(24)
                }
#if DEBUG
                .onConnectionGeometry(.form)
#endif

                if model.errorNotice?.isAuthenticationFailure != true, let error = model.errorMessage {
                    Label(error, systemImage: "exclamationmark.triangle.fill")
                        .font(.subheadline)
                        .foregroundStyle(.red)
                        .padding(14)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(
                            Color.red.opacity(colorScheme == .dark ? 0.15 : 0.08),
                            in: RoundedRectangle(cornerRadius: 14, style: .continuous)
                        )
                        .accessibilityElement(children: .combine)
#if DEBUG
                        .onConnectionGeometry(.error)
#endif
                }

            }
            .padding(.horizontal, 16)
            .padding(.top, isOnboarding ? 2 : 16)
            .padding(.bottom, 16)
            .frame(maxWidth: 620)
            .frame(maxWidth: .infinity)
#if DEBUG
            .onConnectionGeometry(.scrollBody)
#endif
        }
#if DEBUG
        .onConnectionGeometry(.scrollViewport)
#endif
        .scrollBounceBehavior(.basedOnSize)
        .scrollDismissesKeyboard(.interactively)
        .background((isOnboarding ? AssistantTheme.stage(for: colorScheme) : AssistantTheme.canvas(for: colorScheme)).ignoresSafeArea())
        .navigationTitle(isOnboarding ? "Connect Assistant" : "Assistant server")
        .navigationBarTitleDisplayMode(.inline)
        .sensoryFeedback(.success, trigger: connectionSuccessFeedback)
        .sensoryFeedback(.error, trigger: connectionErrorFeedback)
        .toolbar {
            if showsDoneButton {
                ToolbarItem(placement: .cancellationAction) {
                    Button { dismiss() } label: { Image(systemName: "checkmark") }.buttonStyle(AssistantToolbarButtonStyle()).accessibilityLabel("Done")
                }.sharedBackgroundVisibility(.hidden)
            }
        }
        .onAppear {
            serverURL = model.serverURL
            token = KeychainStore.readToken()
            if isOnboarding && model.errorNotice?.isAuthenticationFailure == true {
                rejection.recordFailure(for: ConnectionCredential(serverURL: serverURL, token: token))
            }
            // The onboarding form can appear *because* the automatic connect
            // failed; clearing here would wipe the reason before it renders.
            // Only the deliberately opened settings sheet starts clean.
            if !isOnboarding { model.dismissError() }
        }
#if DEBUG
        .task {
            let environment = ProcessInfo.processInfo.environment
            guard environment["ASSISTANT_VISUAL_REVIEW"] == "1",
                  URLComponents(string: model.serverURL)?.host == "127.0.0.1" else { return }
            let field: ConnectionField
            switch environment["ASSISTANT_VISUAL_REVIEW_FOCUS"] {
            case "server": field = .server
            case "token": field = .token
            default: return
            }
            await Task.yield()
            focusedField = field
        }
#endif
    }

    private var normalizedToken: String {
        token.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private var keyIsRejected: Bool {
        rejection.credential == ConnectionCredential(serverURL: serverURL, token: token)
    }

    private var canConnect: Bool {
        ConnectionSubmissionGuard.allows(serverURL: serverURL, token: token, rejectedCredential: rejection.credential, connecting: connecting)
    }

    private func connect() {
        guard canConnect else { return }

        let attemptedToken = normalizedToken
        let attemptedServerURL = serverURL
        let attemptedCredential = ConnectionCredential(serverURL: attemptedServerURL, token: attemptedToken)
        model.dismissError()
        focusedField = nil
        connecting = true
        Task {
            let connected = await model.saveConnection(serverURL: attemptedServerURL, token: attemptedToken)
            connecting = false
            if connected {
                rejection.clear()
                connectionSuccessFeedback += 1
                if !isOnboarding { dismiss() }
            } else {
                if model.errorNotice?.isAuthenticationFailure == true {
                    rejection.recordFailure(for: attemptedCredential)
                }
                connectionErrorFeedback += 1
            }
        }
    }

}

private enum ConnectionField: Hashable {
    case server
    case token
}

#if DEBUG
/// Passive, opt-in measurements of the actual connection layout. No custom layout.
enum ConnectionGeometryElement: String, Hashable {
    case rootAvailable, scrollViewport, scrollBody, heading, form
    case serverField, keyField, error, primary
}

struct ConnectionGeometrySample {
    let element: ConnectionGeometryElement
    let frame: CGRect
}

struct ConnectionGeometryReporter {
    let report: @MainActor (ConnectionGeometrySample) -> Void
}

private struct ConnectionGeometryReporterKey: EnvironmentKey {
    static let defaultValue: ConnectionGeometryReporter? = nil
}

extension EnvironmentValues {
    var connectionGeometryReporter: ConnectionGeometryReporter? {
        get { self[ConnectionGeometryReporterKey.self] }
        set { self[ConnectionGeometryReporterKey.self] = newValue }
    }
}

private struct ConnectionGeometryObserver: ViewModifier {
    @Environment(\.connectionGeometryReporter) private var reporter
    let element: ConnectionGeometryElement

    @ViewBuilder
    func body(content: Content) -> some View {
        if let reporter {
            content.onGeometryChange(for: CGRect.self) { geometry in
                geometry.frame(in: .global)
            } action: { frame in
                reporter.report(ConnectionGeometrySample(element: element, frame: frame))
            }
        } else {
            content
        }
    }
}

extension View {
    func onConnectionGeometry(_ element: ConnectionGeometryElement) -> some View {
        modifier(ConnectionGeometryObserver(element: element))
    }
}
#endif
