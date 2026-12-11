import SwiftUI
import UIKit

/// AI-Bot's shared type ramp. Sizes describe the default iPhone presentation;
/// Dynamic Type scales the same hierarchy rather than switching to a second style.
enum AssistantTypography {
    static func font(_ role: Role) -> Font {
        if role == .code {
            return .custom("RobotoMono-Regular", size: role.size, relativeTo: role.relativeTo)
        }
        // UIKit's private system face names are not custom font resources;
        // passing them to Font.custom can fall back to a serif face. Scale a
        // semantic system font so both Figma sizes and Dynamic Type survive.
        return .system(role.relativeTo)
            .scaled(by: role.size / role.systemBaseSize)
            .weight(role.weight)
    }

    enum Role: Equatable {
        case body, supporting, caption, title, navigation, button, largeTitle, heading, code

        var size: CGFloat {
            switch self {
            case .body, .title: 16
            case .supporting, .code: 14
            case .caption: 12
            case .navigation: 17
            case .button: 15
            case .largeTitle: 30
            case .heading: 20
            }
        }

        var lineHeight: CGFloat {
            switch self {
            case .body, .title, .navigation: 24
            case .supporting, .button, .code: 20
            case .caption: 16
            case .largeTitle: 36
            case .heading: 28
            }
        }

        var weight: Font.Weight {
            switch self {
            case .title, .navigation, .button, .heading: .semibold
            case .largeTitle: .bold
            default: .regular
            }
        }

        var relativeTo: Font.TextStyle {
            switch self {
            case .caption: .caption
            case .supporting, .code: .subheadline
            case .largeTitle: .largeTitle
            case .heading: .title3
            default: .body
            }
        }

        var systemBaseSize: CGFloat {
            switch self {
            case .caption: 12
            case .supporting, .code: 15
            case .largeTitle: 34
            case .heading: 20
            default: 17
            }
        }
    }
}

private struct AssistantTextStyle: ViewModifier {
    let role: AssistantTypography.Role
    @ScaledMetric private var size: CGFloat
    @ScaledMetric private var lineHeight: CGFloat

    init(_ role: AssistantTypography.Role) {
        self.role = role
        _size = ScaledMetric(wrappedValue: role.size, relativeTo: role.relativeTo)
        _lineHeight = ScaledMetric(wrappedValue: role.lineHeight, relativeTo: role.relativeTo)
    }

    func body(content: Content) -> some View {
        content
            .font(role == .code ? .custom("RobotoMono-Regular", size: size) : .system(size: size, weight: role.weight))
            .lineSpacing(max(0, lineHeight - UIFont.systemFont(ofSize: size).lineHeight))
            // SwiftUI's lineSpacing covers only inter-line gaps. Include the
            // outer half-leading so N lines occupy the source's N×line-height.
            .padding(.vertical, max(0, lineHeight - UIFont.systemFont(ofSize: size).lineHeight) / 2)
            .frame(minHeight: lineHeight, alignment: .leading)
    }
}

extension View {
    func assistantTextStyle(_ role: AssistantTypography.Role) -> some View {
        modifier(AssistantTextStyle(role))
    }
}

/// Search field 660:2434 / 660:2458: flat default, transient focus outline.
private struct AssistantSearchSurface: ViewModifier {
    let isFocused: Bool
    @Environment(\.colorScheme) private var colorScheme

    func body(content: Content) -> some View {
        content
            .padding(.horizontal, 16)
            .padding(.vertical, 4)
            .frame(minHeight: 52)
            .background(AssistantTheme.fieldBackground(for: colorScheme), in: RoundedRectangle(cornerRadius: 24))
            .overlay {
                RoundedRectangle(cornerRadius: 24)
                    .strokeBorder(isFocused ? AssistantTheme.accent(for: colorScheme) : .clear, lineWidth: 2)
                    .allowsHitTesting(false)
            }
    }
}

extension View {
    func assistantSearchSurface(isFocused: Bool) -> some View {
        modifier(AssistantSearchSurface(isFocused: isFocused))
    }
}

struct AssistantSearchClearGlyph: View {
    @Environment(\.colorScheme) private var colorScheme
    var body: some View {
        Image("FigmaSearchClear")
            .renderingMode(.template)
            .resizable()
            .frame(width: 18, height: 18)
            .foregroundStyle(AssistantTheme.inkMuted(for: colorScheme))
            .frame(width: 44, height: 44)
            .contentShape(Rectangle())
            .accessibilityHidden(true)
    }
}

/// Headers use `border`; row and action boundaries use the quieter `border/card`.
/// Overlay this on a section edge when the separator must not add layout height.
struct AssistantDivider: View {
    var strong = false
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        Rectangle()
            .fill(strong ? AssistantTheme.border(for: colorScheme) : AssistantTheme.divider(for: colorScheme))
            .frame(height: 1)
            .accessibilityHidden(true)
    }
}

/// Dialog / Base: one owner for the title, padding, surface, and section edges.
/// Set `padded` to false for rows that supply their own 24-point horizontal inset.
struct AssistantGroupedSection<Content: View>: View {
    var title: String?
    var systemImage: String?
    var iconTint: Color?
    var headerIdentifier: String?
    var padded: Bool
    @ViewBuilder var content: Content
    @Environment(\.colorScheme) private var colorScheme

    init(
        title: String? = nil,
        systemImage: String? = nil,
        iconTint: Color? = nil,
        headerIdentifier: String? = nil,
        padded: Bool = true,
        @ViewBuilder content: () -> Content
    ) {
        self.title = title
        self.systemImage = systemImage
        self.iconTint = iconTint
        self.headerIdentifier = headerIdentifier
        self.padded = padded
        self.content = content()
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if let title {
                HStack(alignment: .top, spacing: 8) {
                    Text(title)
                        .assistantTextStyle(.title)
                        .frame(maxWidth: .infinity, minHeight: 24, alignment: .leading)
                    if let systemImage {
                        Image(systemName: systemImage)
                            .font(.system(size: 20, weight: .regular))
                            .foregroundStyle(iconTint ?? AssistantTheme.accent(for: colorScheme))
                            .frame(width: 24, height: 24)
                            .accessibilityHidden(true)
                    }
                }
                .padding(24)
                .overlay(alignment: .bottom) { AssistantDivider(strong: true) }
                .accessibilityAddTraits(.isHeader)
                .eventRhythmFrame(headerIdentifier ?? "dialog.header")
            }
            VStack(alignment: .leading, spacing: padded ? 24 : 0) { content }
                .padding(padded ? 24 : 0)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        .foregroundStyle(AssistantTheme.ink(for: colorScheme))
        .background(AssistantTheme.raised(for: colorScheme), in: RoundedRectangle(cornerRadius: 24, style: .continuous))
        .clipShape(RoundedRectangle(cornerRadius: 24, style: .continuous))
        .overlay {
            RoundedRectangle(cornerRadius: 24, style: .continuous)
                .strokeBorder(AssistantTheme.divider(for: colorScheme), lineWidth: 1)
                .allowsHitTesting(false)
        }
    }
}

/// Compact status content can live inside a response footer or its own Dialog.
/// The caller owns the surface so streamed text never receives nested paper.
struct AssistantStatusContent: View {
    let message: String
    var systemImage = "clock"
    var isWorking = false
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        HStack(alignment: .top, spacing: 8) {
            Group {
                if isWorking {
                    AssistantSpinner(color: AssistantTheme.accent(for: colorScheme))
                } else {
                    Image(systemName: systemImage).font(.system(size: 16))
                }
            }
            .frame(width: 24, height: 24)
            .accessibilityHidden(true)
            Text(message).assistantTextStyle(.supporting)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, minHeight: 24, alignment: .leading)
        }
        .foregroundStyle(AssistantTheme.inkMuted(for: colorScheme))
        .accessibilityElement(children: .combine)
    }
}

/// Addresses are explicit Apple Maps links; rendering never geocodes or sends them.
struct AssistantLocationLink: View {
    let location: String
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        if let url = GeneratedCardValue.mapsURL(location) {
            Link(destination: url) {
                HStack(alignment: .top, spacing: 8) {
                    Image(systemName: "mappin.and.ellipse").font(.system(size: 16))
                        .frame(width: 24, height: 24).accessibilityHidden(true)
                    Text(location).assistantTextStyle(.supporting).underline()
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .foregroundStyle(AssistantTheme.accent(for: colorScheme))
            .accessibilityLabel("Open address in Apple Maps")
            .accessibilityValue(location)
        }
    }
}

/// Searchable system identifiers. Selection edits the parent's draft only;
/// its existing Save action remains responsible for persistence.
struct SearchableSettingsPicker: View {
    enum Kind { case timeZone, languageRegion }
    let title: String
    let kind: Kind
    @Binding var selection: String
    @State private var choosing = false
    @Environment(\.colorScheme) private var colorScheme

    init(_ title: String, kind: Kind, selection: Binding<String>) {
        self.title = title
        self.kind = kind
        _selection = selection
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(title).assistantTextStyle(.supporting).fontWeight(.semibold)
            Button { choosing = true } label: {
                HStack(spacing: 8) {
                    VStack(alignment: .leading, spacing: 4) {
                        Text(SettingsSelectionOption.name(for: selection, kind: kind))
                            .assistantTextStyle(.body)
                        Text(selection).assistantTextStyle(.supporting)
                            .foregroundStyle(AssistantTheme.inkMuted(for: colorScheme))
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    Image(systemName: "chevron.up.chevron.down")
                        .font(.system(size: 14, weight: .medium))
                        .frame(width: 24, height: 24).accessibilityHidden(true)
                }
                .padding(.horizontal, 20).padding(.vertical, 16)
                .frame(maxWidth: .infinity, minHeight: 56, alignment: .leading)
                .background(AssistantTheme.fieldBackground(for: colorScheme), in: RoundedRectangle(cornerRadius: 12))
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(title)
            .accessibilityValue(SettingsSelectionOption.name(for: selection, kind: kind) + ", " + selection)
            .accessibilityHint("Opens a searchable list")
        }
        .foregroundStyle(AssistantTheme.ink(for: colorScheme))
        .sheet(isPresented: $choosing) {
            SettingsSelectionList(title: title, kind: kind, selection: $selection)
        }
#if DEBUG
        .onAppear {
            guard ProcessInfo.processInfo.environment["ASSISTANT_VISUAL_REVIEW"] == "1",
                  URLComponents(string: UserDefaults.standard.string(forKey: "assistant.server-url") ?? "")?.host == "127.0.0.1",
                  let target = ProcessInfo.processInfo.environment["ASSISTANT_VISUAL_REVIEW_PICKER"],
                  target == (kind == .timeZone ? "time-zone" : "language") else { return }
            choosing = true
        }
#endif
    }
}

private struct SettingsSelectionOption: Identifiable {
    let id: String
    let title: String

    static func name(for identifier: String, kind: SearchableSettingsPicker.Kind) -> String {
        switch kind {
        case .timeZone:
            let city = identifier.split(separator: "/").last.map(String.init)?.replacingOccurrences(of: "_", with: " ") ?? identifier
            let name = TimeZone(identifier: identifier)?.localizedName(for: .generic, locale: .current)
            return name.map { city == $0 ? city : "\(city) · \($0)" } ?? identifier
        case .languageRegion:
            return Locale.current.localizedString(forIdentifier: identifier) ?? identifier
        }
    }

    static func options(kind: SearchableSettingsPicker.Kind, current: String) -> [Self] {
        let identifiers: [String]
        switch kind {
        case .timeZone: identifiers = TimeZone.knownTimeZoneIdentifiers
        case .languageRegion:
            identifiers = Locale.availableIdentifiers.map { $0.replacingOccurrences(of: "_", with: "-") }
                .filter { $0.range(of: "^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$", options: .regularExpression) != nil }
        }
        return Set(identifiers + (current.isEmpty ? [] : [current]))
            .map { Self(id: $0, title: name(for: $0, kind: kind)) }
            .sorted { $0.title == $1.title ? $0.id < $1.id : $0.title.localizedStandardCompare($1.title) == .orderedAscending }
    }
}

private struct SettingsSelectionList: View {
    let title: String
    let kind: SearchableSettingsPicker.Kind
    @Binding var selection: String
    @State private var query = ""
    @State private var options: [SettingsSelectionOption] = []
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var colorScheme

    private var filtered: [SettingsSelectionOption] {
        let search = query.trimmingCharacters(in: .whitespacesAndNewlines)
        return search.isEmpty ? options : options.filter {
            $0.title.localizedCaseInsensitiveContains(search) || $0.id.localizedCaseInsensitiveContains(search)
        }
    }

    var body: some View {
        NavigationStack {
            List {
                if filtered.isEmpty {
                    Text("No matches. Try a different search.").assistantTextStyle(.supporting)
                        .foregroundStyle(AssistantTheme.inkMuted(for: colorScheme))
                }
                ForEach(filtered) { option in
                    Button {
                        selection = option.id
                        dismiss()
                    } label: {
                        HStack(spacing: 8) {
                            VStack(alignment: .leading, spacing: 4) {
                                Text(option.title).assistantTextStyle(.body)
                                Text(option.id).assistantTextStyle(.supporting)
                                    .foregroundStyle(AssistantTheme.inkMuted(for: colorScheme))
                            }
                            .frame(maxWidth: .infinity, alignment: .leading)
                            Image(systemName: "checkmark").frame(width: 24, height: 24)
                                .opacity(option.id == selection ? 1 : 0).accessibilityHidden(true)
                        }
                        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityAddTraits(option.id == selection ? .isSelected : [])
                    .listRowBackground(AssistantTheme.raised(for: colorScheme))
                }
            }
            .listStyle(.insetGrouped)
            .scrollContentBackground(.hidden)
            .background(AssistantTheme.canvas(for: colorScheme))
            .foregroundStyle(AssistantTheme.ink(for: colorScheme))
            .searchable(text: $query, prompt: "Search \(title.lowercased())")
            .textInputAutocapitalization(.never).autocorrectionDisabled()
            .navigationTitle(title).navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    AssistantNavigationButton("Close", systemImage: "xmark") { dismiss() }
                }
            }
            .task {
                options = SettingsSelectionOption.options(kind: kind, current: selection)
#if DEBUG
                if ProcessInfo.processInfo.environment["ASSISTANT_VISUAL_REVIEW"] == "1",
                   URLComponents(string: UserDefaults.standard.string(forKey: "assistant.server-url") ?? "")?.host == "127.0.0.1" {
                    query = ProcessInfo.processInfo.environment["ASSISTANT_VISUAL_REVIEW_SEARCH"] ?? ""
                }
#endif
            }
        }
    }
}

/// Page flow for labeled editors. Native fields, pickers, keyboard focus and
/// submission actions stay with the caller; this supplies the Figma geometry.
struct AssistantEditor<Content: View>: View {
    @ViewBuilder var content: Content

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) { content }
                .padding(16)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        .scrollDismissesKeyboard(.interactively)
        .assistantEditorChrome()
    }
}

/// The native text controls keep their editing, keyboard and focus behavior;
/// only their prompts opt into Figma's text-muted token in the selected mode.
struct AssistantTextField: View {
    private let label: Text
    @Binding private var text: String
    private let axis: Axis
    @Environment(\.colorScheme) private var colorScheme

    init(_ title: LocalizedStringKey, text: Binding<String>, axis: Axis = .horizontal) {
        label = Text(title)
        _text = text
        self.axis = axis
    }

    init<S: StringProtocol>(_ title: S, text: Binding<String>, axis: Axis = .horizontal) {
        label = Text(String(title))
        _text = text
        self.axis = axis
    }

    var body: some View {
        TextField(text: $text, prompt: label.foregroundColor(AssistantTheme.inkMuted(for: colorScheme)), axis: axis) { label }
    }
}

struct AssistantSecureField: View {
    private let label: Text
    @Binding private var text: String
    @Environment(\.colorScheme) private var colorScheme

    init(_ title: LocalizedStringKey, text: Binding<String>) {
        label = Text(title)
        _text = text
    }

    init<S: StringProtocol>(_ title: S, text: Binding<String>) {
        label = Text(String(title))
        _text = text
    }

    var body: some View {
        SecureField(text: $text, prompt: label.foregroundColor(AssistantTheme.inkMuted(for: colorScheme))) { label }
    }
}

struct AssistantInputSurface<Content: View>: View {
    var error: String?
    var isFocused = false
    @FocusState private var containsFocus: Bool
    @ViewBuilder var content: Content
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.isEnabled) private var isEnabled

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            content
                .textFieldStyle(.plain)
                .assistantTextStyle(.body)
                .padding(.horizontal, 20)
                .padding(.vertical, 16)
                .frame(maxWidth: .infinity, minHeight: 56, alignment: .leading)
            if let error, !error.isEmpty {
                Text(error)
                    .assistantTextStyle(.supporting)
                    .foregroundStyle(AssistantTheme.errorInk(for: colorScheme))
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 20)
                    .padding(.vertical, 12)
                    .overlay(alignment: .top) {
                        Rectangle().fill(AssistantTheme.fieldErrorBorder.opacity(0.25)).frame(height: 1)
                    }
            }
        }
        // Observe focus within this surface without changing the owner's
        // field-specific binding used for Next, Go or validation navigation.
        .focused($containsFocus)
        .foregroundStyle(isEnabled ? AssistantTheme.ink(for: colorScheme) : AssistantTheme.inkMuted(for: colorScheme))
        .background(error == nil ? AssistantTheme.fieldBackground(for: colorScheme) : AssistantTheme.fieldErrorBackground)
        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay {
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(error == nil ? ((isFocused || containsFocus) ? AssistantTheme.accent(for: colorScheme) : .clear) : AssistantTheme.fieldErrorBorder, lineWidth: 2)
                .allowsHitTesting(false)
        }
    }
}

/// Row supplies content, not an action: its caller remains a real Button,
/// NavigationLink, Toggle, or context-menu host with the original behavior.
struct AssistantRow: View {
    let title: String
    var detail: String?
    var systemImage: String?
    var showsChevron = false
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        HStack(spacing: 8) {
            if let systemImage {
                Image(systemName: systemImage)
                    .font(.system(size: 20, weight: .regular))
                    .foregroundStyle(AssistantTheme.accent(for: colorScheme))
                    .frame(width: 24, height: 24)
                    .accessibilityHidden(true)
            }
            VStack(alignment: .leading, spacing: 4) {
                Text(title).assistantTextStyle(.body)
                    .foregroundStyle(AssistantTheme.ink(for: colorScheme))
                if let detail, !detail.isEmpty {
                    Text(detail).assistantTextStyle(.supporting)
                        .foregroundStyle(AssistantTheme.inkMuted(for: colorScheme))
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            if showsChevron {
                Image(systemName: "chevron.right")
                    .font(.system(size: 16, weight: .regular))
                    .foregroundStyle(AssistantTheme.accent(for: colorScheme))
                    .frame(width: 24, height: 24)
                    .accessibilityHidden(true)
            }
        }
        .padding(.horizontal, 24)
        .padding(.vertical, 16)
        .frame(maxWidth: .infinity, minHeight: 56, alignment: .leading)
        .contentShape(Rectangle())
    }
}

struct AssistantToolbarButtonStyle: PrimitiveButtonStyle {
    @Environment(\.colorScheme) private var colorScheme

    func makeBody(configuration: Configuration) -> some View {
        Button(configuration)
            .labelStyle(.iconOnly)
            .font(.system(size: 20, weight: .regular))
            .tint(AssistantTheme.accent(for: colorScheme))
            .buttonStyle(.glass)
            .buttonBorderShape(.circle)
            .controlSize(.large)
            .frame(minWidth: 44, minHeight: 44)
    }
}

/// Menus do not apply ButtonStyle to their labels in the navigation bar.
struct AssistantToolbarMenuLabel: View {
    let title: String
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.isEnabled) private var isEnabled

    var body: some View {
        Image(systemName: "ellipsis")
            .font(.system(size: 20))
            .foregroundStyle(AssistantTheme.accent(for: colorScheme).opacity(isEnabled ? 1 : 0.36))
            .frame(width: 44, height: 44)
            .glassEffect(.regular.interactive(isEnabled), in: Circle())
            .contentShape(Circle())
            .accessibilityLabel(title)
    }
}

struct AssistantNavigationButton: View {
    let title: String
    let systemImage: String
    let action: () -> Void

    init(_ title: String, systemImage: String, action: @escaping () -> Void) {
        self.title = title
        self.systemImage = systemImage
        self.action = action
    }

    var body: some View {
        Button(action: action) { Label(title, systemImage: systemImage) }
            .buttonStyle(AssistantToolbarButtonStyle())
            .accessibilityLabel(title)
    }
}

/// Figma Loading / Spinner (1175:2908): two clockwise turns in two seconds.
/// The downloaded vector assets retain the exact source track and arc.
struct AssistantSpinner: View {
    var color: Color = AssistantTheme.accent
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var origin = Date()

    var body: some View {
        TimelineView(.animation(minimumInterval: 1.0 / 60, paused: reduceMotion)) { context in
            ZStack {
                Image("FigmaLoadingTrack")
                    .resizable()
                    .frame(width: 18, height: 18)
                Image("FigmaLoadingArc")
                    .resizable()
                    .frame(width: 20, height: 20)
                    .rotationEffect(.radians(reduceMotion ? 0 : context.date.timeIntervalSince(origin) * 2 * .pi))
            }
            .foregroundStyle(color)
            .frame(width: 20, height: 20)
        }
        .frame(width: 20, height: 20)
        .accessibilityHidden(true)
    }
}

/// Shared 52pt segmented field. Empty selection is an unanswered question.
struct AssistantSegments: View {
    struct Option: Identifiable {
        let id: String
        let title: String
    }
    let title: String
    let options: [Option]
    @Binding var selection: String
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    var body: some View {
        let layout = dynamicTypeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(spacing: 4))
            : AnyLayout(HStackLayout(spacing: 0))
        layout {
            ForEach(options) { option in
                Button { selection = option.id } label: {
                    Text(option.title)
                        .assistantTextStyle(.supporting)
                        .fontWeight(selection == option.id ? .semibold : .regular)
                        .foregroundStyle(selection == option.id ? AssistantTheme.onPrimary(for: colorScheme) : AssistantTheme.inkMuted(for: colorScheme))
                        .frame(maxWidth: .infinity, minHeight: 44)
                        .background(selection == option.id ? AssistantTheme.accent(for: colorScheme) : .clear,
                                    in: Capsule())
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("\(title): \(option.title)")
                .accessibilityAddTraits(selection == option.id ? .isSelected : [])
            }
        }
        .padding(4)
        .background(AssistantTheme.fieldBackground(for: colorScheme), in: RoundedRectangle(cornerRadius: 24))
    }
}

/// A custom Figma Back control must keep UIKit's interactive edge-pop available.
/// Scope the delegate to the visible screen; root stacks cannot begin a pop.
struct AssistantNavigationGestureSupport: UIViewControllerRepresentable {
    func makeUIViewController(context: Context) -> Controller { Controller() }
    func updateUIViewController(_ controller: Controller, context: Context) {
        DispatchQueue.main.async { [weak controller] in controller?.installIfVisible() }
    }

    final class Controller: UIViewController, UIGestureRecognizerDelegate {
        private weak var trackedNavigation: UINavigationController?
        private weak var previousDelegate: UIGestureRecognizerDelegate?

        override func viewDidAppear(_ animated: Bool) {
            super.viewDidAppear(animated)
            installIfVisible()
        }

        func installIfVisible() {
            guard viewIfLoaded?.window != nil, let navigation = navigationController,
                  let gesture = navigation.interactivePopGestureRecognizer else { return }
            trackedNavigation = navigation
            if gesture.delegate !== self {
                previousDelegate = gesture.delegate
                gesture.delegate = self
            }
            let canPop = navigation.viewControllers.count > 1
            if gesture.isEnabled != canPop { gesture.isEnabled = canPop }
        }

        override func viewDidDisappear(_ animated: Bool) {
            super.viewDidDisappear(animated)
            if let gesture = trackedNavigation?.interactivePopGestureRecognizer, gesture.delegate === self {
                gesture.delegate = previousDelegate
            }
        }

        func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
            guard let navigation = trackedNavigation else { return false }
            return navigation.viewControllers.count > 1 && navigation.transitionCoordinator == nil
        }
    }
}

#if DEBUG
struct AssistantNativePreviewConfiguration: ViewModifier {
    let serverURL: String
    private var isLocalReview: Bool {
        ProcessInfo.processInfo.environment["ASSISTANT_VISUAL_REVIEW"] == "1"
            && URLComponents(string: serverURL)?.host == "127.0.0.1"
    }
    @ViewBuilder func body(content: Content) -> some View {
        if isLocalReview {
            content
                .dynamicTypeSize(ProcessInfo.processInfo.environment["ASSISTANT_VISUAL_REVIEW_TYPE"] == "AX3" ? .accessibility3 : .large)
                .background(AssistantNativePreviewScrollOffset())
        } else { content }
    }
}

/// Positions the real horizontal scroll view for clipping screenshots. This
/// local-only DEBUG probe does not simulate a finger gesture or change data.
private struct AssistantNativePreviewScrollOffset: UIViewRepresentable {
    func makeUIView(context: Context) -> UIView { UIView() }
    func updateUIView(_ view: UIView, context: Context) {
        let environment = ProcessInfo.processInfo.environment
        let horizontal = environment["ASSISTANT_VISUAL_REVIEW_SCROLL_OFFSET"].flatMap(Double.init)
        let vertical = environment["ASSISTANT_VISUAL_REVIEW_VERTICAL_OFFSET"].flatMap(Double.init)
        guard horizontal != nil || vertical != nil else { return }
        DispatchQueue.main.asyncAfter(deadline: .now() + 3) { [weak view] in
            guard let window = view?.window else { return }
            func position(_ candidate: UIView) {
                if let scroll = candidate as? UIScrollView {
                    if let horizontal, scroll.contentSize.width > scroll.bounds.width + 20 {
                        scroll.setContentOffset(CGPoint(x: min(max(0, CGFloat(horizontal)), scroll.contentSize.width - scroll.bounds.width), y: scroll.contentOffset.y), animated: false)
                    }
                    if let vertical, scroll.contentSize.height > scroll.bounds.height + 20 {
                        scroll.setContentOffset(CGPoint(x: scroll.contentOffset.x, y: min(max(0, CGFloat(vertical)), scroll.contentSize.height - scroll.bounds.height)), animated: false)
                    }
                    scroll.subviews.forEach(position)
                } else {
                    candidate.subviews.forEach(position)
                }
            }
            position(window)
        }
    }
}
#endif
