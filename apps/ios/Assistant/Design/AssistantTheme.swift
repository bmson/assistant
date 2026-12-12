import SwiftUI

private struct ConversationViewportWidthKey: EnvironmentKey {
    static let defaultValue: CGFloat? = nil
}

extension EnvironmentValues {
    /// Stationary safe-area viewport width, before transcript gutters.
    var conversationViewportWidth: CGFloat? {
        get { self[ConversationViewportWidthKey.self] }
        set { self[ConversationViewportWidthKey.self] = newValue }
    }
}

/// The appearance selected in Settings; both modes use the Figma Theme variables.
enum AssistantAppearance: String, CaseIterable, Identifiable {
    case system
    case light
    case dark

    static let defaultsKey = "assistant.appearance"

    var id: Self { self }

    var label: String {
        switch self {
        case .system: "System"
        case .light: "Light"
        case .dark: "Dark"
        }
    }

    var colorScheme: ColorScheme? {
        switch self {
        case .system: nil
        case .light: .light
        case .dark: .dark
        }
    }
}

enum AssistantTheme {
    // AI-Bot Library, Theme/Spacing/Radius variables (2026-11-14).
    enum ConversationSpacing {
        static let surfaceGap: CGFloat = 16
        static let horizontalInset: CGFloat = 24
        static let verticalInset: CGFloat = 24
        static let maximumHorizontalInset: CGFloat = 24
        static let maximumVerticalInset: CGFloat = 24
        static let proseVerticalInset: CGFloat = 24
        static func horizontalInset(viewportWidth: CGFloat?, accessibility: Bool) -> CGFloat { 24 }
        static func verticalInset(scaled: CGFloat, accessibility: Bool) -> CGFloat { 24 }
        static let contextHorizontalInset: CGFloat = 24
        static let contextVerticalInset: CGFloat = 16
        static let contextCornerRadius: CGFloat = 24
    }

    static let heroCornerRadius: CGFloat = 24
    static let conversationCornerRadius: CGFloat = 24
    static let cardCornerRadius: CGFloat = 24
    static let panelCornerRadius: CGFloat = 12
    static let controlCornerRadius: CGFloat = 12
    static let chatCardCornerRadius: CGFloat = 24
    static let responseCardMinHeight: CGFloat = 56
    static let compactGutter: CGFloat = 16
    static let cardStackSpacing: CGFloat = 16
    static let cardContentSpacing: CGFloat = 12
    static let actionSpacing: CGFloat = 8
    static let canvas = Color(hex: 0xF4F5F1)
    // Theme/canvas/utility resolves through surface-muted in the selected mode.
    static let canvasDark = Color(hex: 0x181F1A)
    static let raised = Color.white
    static let raisedDark = Color(hex: 0x2D352F)
    static let dashboardPaper = raised
    static let dashboardPaperDark = raisedDark
    static let sunken = Color(hex: 0xE7EDE8)
    static let sunkenDark = Color(hex: 0x181F1A)
    static let ink = Color(hex: 0x181F1A)
    static let inkDark = Color.white
    static let inkMuted = Color(hex: 0x48534B)
    static let inkMutedDark = Color(hex: 0xC7D1CA)
    static let accent = Color(hex: 0x116C47)
    static let accentLight = Color(hex: 0x6DC397)
    static let success = accent
    static let successDark = accentLight
    static let stage = Color(hex: 0x2B8253)
    static let stageDark = Color(hex: 0x124830)
    static let stageStrong = Color(hex: 0xF6F9F7)
    static let stageWell = Color(hex: 0x1E613E)
    static let stageWellDark = Color(hex: 0x193424)
    // 85% chat ink composited over the composer well, kept opaque for a stable reading pair.
    static let stageSecondary = Color(hex: 0xD6E2DB)
    static let bubblePaper = Color.white
    // Theme/chat-card aliases surface in the selected Light or Dark mode.
    static let bubblePaperDark = raisedDark
    static let bubblePaperInk = ink
    static let bubblePaperInkDark = inkDark
    static let companionHousing = Color(hex: 0x181F1A)
    static let warning = Color(hex: 0x513800)
    static let warningDark = Color(hex: 0xFDF6EA)
    static let warningSurface = Color(hex: 0xFDF6EA)
    static let warningSurfaceDark = Color(hex: 0x513800)
    static let warningInk = warning
    static let warningInkDark = warningDark
    static let notificationBadge = Color(hex: 0xCD3433)
    static let errorSurface = Color(hex: 0xFFF4F3)
    static let errorSurfaceDark = Color(hex: 0x6B1E1C)
    static let errorInk = Color(hex: 0x6B1E1C)
    static let errorInkDark = Color(hex: 0xFFF4F3)
    static let fieldErrorBackground = Color(hex: 0xCD3433, alpha: 0.10)
    static let fieldErrorBorder = Color(hex: 0xCD3433)
    static let stageDepth = Color(hex: 0x124830)
    static let stageWarningSurface = warningSurface
    static let stageWarningInk = warningInk

    static func border(for scheme: ColorScheme) -> Color {
        Color(hex: scheme == .dark ? 0x48534B : 0xC7D1CA)
    }
    static func divider(for scheme: ColorScheme) -> Color {
        Color(hex: scheme == .dark ? 0x48534B : 0xDFE6E0)
    }
    static func primaryMuted(for scheme: ColorScheme) -> Color {
        Color(hex: scheme == .dark ? 0x0E271B : 0xCFEDDC)
    }
    static func fieldBackground(for scheme: ColorScheme) -> Color { sunken(for: scheme) }
    // Theme/control-neutral, used by the switch's Off track (824:2418).
    static func controlNeutral(for scheme: ColorScheme) -> Color {
        Color(hex: scheme == .dark ? 0xA5B1A9 : 0x636F67)
    }
    static func onPrimary(for scheme: ColorScheme) -> Color { scheme == .dark ? ink : .white }
    static func primaryPressed(for scheme: ColorScheme) -> Color {
        Color(hex: scheme == .dark ? 0xA3D9BB : 0x0C5539)
    }
    static func secondaryPressed(for scheme: ColorScheme) -> Color {
        Color(hex: scheme == .dark ? 0x0E271B : 0xB9E1CB)
    }
    static func disabledControl(for scheme: ColorScheme) -> Color {
        Color(hex: scheme == .dark ? 0x181F1A : 0xEDF0EC)
    }
    static func disabledText(for scheme: ColorScheme) -> Color {
        Color(hex: scheme == .dark ? 0xC7D1CA : 0x707B72)
    }

    static func canvas(for scheme: ColorScheme) -> Color {
        scheme == .dark ? canvasDark : canvas
    }

    static func raised(for scheme: ColorScheme) -> Color {
        scheme == .dark ? raisedDark : raised
    }

    static func dashboardPaper(for scheme: ColorScheme) -> Color {
        scheme == .dark ? dashboardPaperDark : dashboardPaper
    }

    static func sunken(for scheme: ColorScheme) -> Color {
        scheme == .dark ? sunkenDark : sunken
    }

    static func ink(for scheme: ColorScheme) -> Color {
        scheme == .dark ? inkDark : ink
    }

    static func inkMuted(for scheme: ColorScheme) -> Color {
        scheme == .dark ? inkMutedDark : inkMuted
    }

    static func accent(for scheme: ColorScheme) -> Color {
        scheme == .dark ? accentLight : accent
    }

    static func success(for scheme: ColorScheme) -> Color {
        scheme == .dark ? successDark : success
    }

    static func warning(for scheme: ColorScheme) -> Color {
        scheme == .dark ? warningDark : warning
    }

    static func bubblePaper(for scheme: ColorScheme) -> Color {
        scheme == .dark ? bubblePaperDark : bubblePaper
    }

    static func bubblePaperInk(for scheme: ColorScheme) -> Color {
        scheme == .dark ? bubblePaperInkDark : bubblePaperInk
    }

    static func warningSurface(for scheme: ColorScheme) -> Color {
        scheme == .dark ? warningSurfaceDark : warningSurface
    }

    static func warningInk(for scheme: ColorScheme) -> Color {
        scheme == .dark ? warningInkDark : warningInk
    }

    static func errorSurface(for scheme: ColorScheme) -> Color {
        scheme == .dark ? errorSurfaceDark : errorSurface
    }

    static func errorInk(for scheme: ColorScheme) -> Color {
        scheme == .dark ? errorInkDark : errorInk
    }

    static func stage(for scheme: ColorScheme) -> Color {
        scheme == .dark ? stageDark : stage
    }

    static func stageWell(for scheme: ColorScheme) -> Color {
        scheme == .dark ? stageWellDark : stageWell
    }

    /// The chat's accent, tinted by the companion's color mood.
    ///
    /// A `[theme:]` cue re-tints the accent and leaves the stage alone, which is
    /// what the web client has always done (`globals.css`, "Companion chat
    /// themes"). The stage used to carry the mood here instead, so one cue
    /// repainted the whole conversation background — a swing with no visible
    /// cause, since the cue tag never reaches the reader.
    ///
    /// Deliberately does not vary by color scheme: the stage is dark in both, so
    /// one light tint reads on either — the same reasoning as
    /// `stageWarningSurface`. The three mood tints are the web values verbatim;
    /// the resting tint stays this app's own `0xB9ECCF` rather than web's
    /// `#9fe7c0`, so the default look is unchanged.
    static func chatAccent(mood: CompanionMood = .default) -> Color {
        switch mood {
        case .warmAmber: Color(hex: 0xFCD390)
        case .softRose: Color(hex: 0xF7BCD2)
        case .coolSky: Color(hex: 0xA5DAF6)
        case .default: Color(hex: 0xB9ECCF)
        }
    }
}

extension Color {
    init(hex: UInt, alpha: Double = 1) {
        self.init(
            .sRGB,
            red: Double((hex >> 16) & 0xff) / 255,
            green: Double((hex >> 8) & 0xff) / 255,
            blue: Double(hex & 0xff) / 255,
            opacity: alpha
        )
    }
}

extension View {
    /// Shared shell for pages revealed from the pull-up directory. Keeping the
    /// canvas, navigation treatment, tint, and scrolling behavior here prevents
    /// submenu pages from slowly becoming a collection of unrelated mini-apps.
    func assistantSubmenuChrome(showsBack: Bool = true, scrollsUnderHeader: Bool = false) -> some View {
        modifier(AssistantSubmenuChrome(showsBack: showsBack, scrollsUnderHeader: scrollsUnderHeader))
    }

    /// The shared content-card spec: 24pt padding, 24pt radius, deliberate
    /// minimum optical height, and a hairline stroke. Warning cards (memory
    /// review, approvals) pass a surface and stroke tint so they keep the same
    /// geometry instead of hand-rolling a near-copy.
    func assistantCard(
        in scheme: ColorScheme,
        surface: Color? = nil,
        strokeTint: Color? = nil,
        padded: Bool = true
    ) -> some View {
        let shape = RoundedRectangle(cornerRadius: AssistantTheme.cardCornerRadius, style: .continuous)

        return self
            .padding(padded ? 24 : 0)
            .frame(minHeight: AssistantTheme.responseCardMinHeight)
            .background(surface ?? AssistantTheme.raised(for: scheme), in: shape)
            .overlay {
                shape
                    .stroke(
                        strokeTint?.opacity(0.28) ?? AssistantTheme.divider(for: scheme),
                        lineWidth: 1
                    )
            }
    }

    /// The recessed companion to `assistantCard`, for summary and info
    /// panels. A recessed panel is intentionally quieter and tighter than a
    /// content card so nested summaries do not compete with the page's main
    /// action.
    func assistantPanel(in scheme: ColorScheme) -> some View {
        self
            .padding(16)
            .background(
                AssistantTheme.sunken(for: scheme),
                in: RoundedRectangle(cornerRadius: AssistantTheme.panelCornerRadius, style: .continuous)
            )
    }
}

/// Wraps compact controls instead of forcing them into a clipped horizontal row.
struct AssistantFlowLayout: Layout {
    var spacing: CGFloat = 8

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let sizes = measuredSizes(subviews, width: proposal.width)
        let metrics = Self.metrics(
            sizes: sizes,
            availableWidth: proposal.width ?? .greatestFiniteMagnitude,
            spacing: spacing
        )
        return CGSize(width: proposal.width ?? metrics.size.width, height: metrics.size.height)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        let sizes = measuredSizes(subviews, width: bounds.width)
        let metrics = Self.metrics(sizes: sizes, availableWidth: bounds.width, spacing: spacing)
        for (index, subview) in subviews.enumerated() {
            let origin = metrics.origins[index]
            subview.place(
                at: CGPoint(x: bounds.minX + origin.x, y: bounds.minY + origin.y),
                anchor: .topLeading,
                proposal: ProposedViewSize(sizes[index])
            )
        }
    }

    private func measuredSizes(_ subviews: Subviews, width: CGFloat?) -> [CGSize] {
        subviews.map { subview in
            let ideal = subview.sizeThatFits(.unspecified)
            guard let width, ideal.width > width else { return ideal }
            return subview.sizeThatFits(ProposedViewSize(width: max(0, width), height: nil))
        }
    }

    struct Metrics {
        let size: CGSize
        let origins: [CGPoint]
    }

    static func metrics(sizes: [CGSize], availableWidth: CGFloat, spacing: CGFloat) -> Metrics {
        var origins: [CGPoint] = []
        var x: CGFloat = 0
        var y: CGFloat = 0
        var rowHeight: CGFloat = 0
        var contentWidth: CGFloat = 0

        for size in sizes {
            let proposedX = x == 0 ? 0 : x + spacing
            if x > 0, proposedX + size.width > availableWidth {
                x = 0
                y += rowHeight + spacing
                rowHeight = 0
            } else {
                x = proposedX
            }
            origins.append(CGPoint(x: x, y: y))
            x += size.width
            rowHeight = max(rowHeight, size.height)
            contentWidth = max(contentWidth, x)
        }
        return Metrics(size: CGSize(width: contentWidth, height: y + rowHeight), origins: origins)
    }
}

private struct AssistantSubmenuChrome: ViewModifier {
    let showsBack: Bool
    let scrollsUnderHeader: Bool
    @State private var backItemID = UUID().uuidString
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.dismiss) private var dismiss

    func body(content: Content) -> some View {
        content
            .disclosureGroupStyle(AssistantEvidenceDisclosureStyle())
            .scrollBounceBehavior(.basedOnSize)
            .scrollEdgeEffectStyle(scrollsUnderHeader ? .soft : .hard, for: .top)
            .background(AssistantTheme.canvas(for: colorScheme).ignoresSafeArea())
            .tint(AssistantTheme.accent(for: colorScheme))
            .navigationBarTitleDisplayMode(.inline)
            .navigationBarBackButtonHidden()
            .toolbar(.visible, for: .navigationBar)
            .toolbarBackground(AssistantTheme.canvas(for: colorScheme), for: .navigationBar)
            .toolbarBackground(scrollsUnderHeader ? .hidden : .visible, for: .navigationBar)
            .toolbar {
                if showsBack {
                    ToolbarItem(id: backItemID, placement: .topBarLeading) {
                        AssistantNavigationButton("Back", systemImage: "chevron.left") { dismiss() }
                    }
                    .sharedBackgroundVisibility(.hidden)
                }
            }
            .background { AssistantNavigationGestureSupport() }
    }
}

/// Native field behavior, with the same paper/canvas pair as the rest of the
/// workspace. Apply row styling inside the builder so it reaches each Section.
struct AssistantForm<Content: View>: View {
    @Environment(\.colorScheme) private var colorScheme
    @ViewBuilder let content: Content

    var body: some View {
        Form { content.listRowBackground(AssistantTheme.raised(for: colorScheme)) }
            .headerProminence(.increased)
            .environment(\.defaultMinListRowHeight, 44)
            .listSectionSpacing(20)
            .assistantEditorChrome()
    }
}

/// Keep a field's purpose visible after its placeholder becomes a value.
/// The native input supplies the accessibility label; the visual heading avoids
/// a duplicate VoiceOver stop and never changes focus or selection behaviour.
struct AssistantField<Content: View>: View {
    @Environment(\.colorScheme) private var colorScheme
    let title: String
    let error: String?
    @ViewBuilder let content: Content

    init(_ title: String, error: String? = nil, @ViewBuilder content: () -> Content) {
        self.title = title
        self.error = error
        self.content = content()
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(title)
                .assistantTextStyle(.supporting)
                .fontWeight(.semibold)
                .foregroundStyle(AssistantTheme.ink(for: colorScheme))
                .accessibilityHidden(true)
            AssistantInputSurface(error: error) { content.accessibilityLabel(title) }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

struct AssistantSettingsList<Content: View>: View {
    @Environment(\.colorScheme) private var colorScheme
    @ViewBuilder let content: Content

    var body: some View {
        List { content.listRowBackground(AssistantTheme.raised(for: colorScheme)) }
            .listStyle(.insetGrouped)
            .headerProminence(.increased)
            .environment(\.defaultMinListRowHeight, 44)
            .listSectionSpacing(20)
            .labelStyle(AssistantSettingsLabelStyle())
            .assistantEditorChrome()
    }
}

extension View {
    func assistantEditorChrome() -> some View { modifier(AssistantEditorChrome()) }
}

private struct AssistantEditorChrome: ViewModifier {
    @Environment(\.colorScheme) private var colorScheme
    func body(content: Content) -> some View {
        content
            .disclosureGroupStyle(AssistantEvidenceDisclosureStyle())
            .scrollContentBackground(.hidden)
            .background(AssistantTheme.canvas(for: colorScheme).ignoresSafeArea())
            .tint(AssistantTheme.accent(for: colorScheme))
            .navigationBarTitleDisplayMode(.inline)
            .toolbarBackground(AssistantTheme.canvas(for: colorScheme), for: .navigationBar)
    }
}

/// Keeps utility-list symbols on one optical column. SwiftUI's default Label
/// width varies with each SF Symbol, which makes settings rows look ragged;
/// a quiet fixed icon lane gives the text a consistent start without changing
/// the list's native typography, tint, or control behavior.
private struct AssistantSettingsLabelStyle: LabelStyle {
    @ScaledMetric(relativeTo: .body) private var iconColumnWidth: CGFloat = 24
    @ScaledMetric(relativeTo: .body) private var iconTextSpacing: CGFloat = 8

    func makeBody(configuration: Configuration) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: iconTextSpacing) {
            configuration.icon
                .font(.body.weight(.regular))
                .frame(width: iconColumnWidth, alignment: .center)
                .accessibilityHidden(true)
            configuration.title
        }
        .contentShape(Rectangle())
    }
}

enum AssistantMotion {
    static func response(reduceMotion: Bool) -> Animation? {
        reduceMotion ? nil : .easeOut(duration: 0.16)
    }
}

/// A single moving selection surface, rather than a separate pill animation
/// on every option. List contents are deliberately outside this animation.
struct AssistantFilterPicker<Option: Hashable & Identifiable>: View {
    let title: String
    let options: [Option]
    @Binding var selection: Option
    let label: (Option) -> String
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Namespace private var selectionSpace

    var body: some View {
        if dynamicTypeSize.isAccessibilitySize {
            Picker(title, selection: $selection) {
                ForEach(options) { Text(label($0)).tag($0) }
            }
            .pickerStyle(.menu)
            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
            .assistantPanel(in: colorScheme)
        } else {
            ScrollViewReader { proxy in
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 0) {
                        ForEach(options) { option in
                            Button { selection = option } label: {
                                Text(label(option))
                                    .assistantTextStyle(.supporting)
                                    .fontWeight(selection == option ? .semibold : .regular)
                                    .lineLimit(1)
                                    .foregroundStyle(selection == option
                                        ? AssistantTheme.onPrimary(for: colorScheme)
                                        : AssistantTheme.inkMuted(for: colorScheme))
                                    .padding(.horizontal, 8)
                                    .frame(minHeight: 44)
                                    .containerRelativeFrame(.horizontal, count: max(2, min(options.count, 3)), spacing: 0)
                                    .background {
                                        if selection == option {
                                            Capsule()
                                                .fill(AssistantTheme.accent(for: colorScheme))
                                                .matchedGeometryEffect(id: "selection", in: selectionSpace)
                                        }
                                    }
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel("\(title): \(label(option))")
                            .accessibilityAddTraits(selection == option ? .isSelected : [])
                            .id(option.id)
                        }
                    }
                    .animation(AssistantMotion.response(reduceMotion: reduceMotion), value: selection)
                }
                // Mask the moving contents inside a stationary, inset track.
                // A rounded background alone leaves scrolling selections square-cut.
                .clipShape(RoundedRectangle(cornerRadius: 20))
                .padding(4)
                .background(AssistantTheme.sunken(for: colorScheme),
                    in: RoundedRectangle(cornerRadius: 24))
                .clipShape(RoundedRectangle(cornerRadius: 24))
                .onChange(of: selection) { _, selected in
                    withAnimation(AssistantMotion.response(reduceMotion: reduceMotion)) {
                        proxy.scrollTo(selected.id, anchor: .center)
                    }
                }
            }
        }
    }
}

/// Subpage evidence expands in place with a coordinated chevron. The chat
/// transcript retains its own non-animated disclosure/scroll arbitration.
struct AssistantEvidenceDisclosureStyle: DisclosureGroupStyle {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.colorScheme) private var colorScheme

    func makeBody(configuration: Configuration) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            Button {
                withAnimation(AssistantMotion.response(reduceMotion: reduceMotion)) {
                    configuration.isExpanded.toggle()
                }
            } label: {
                HStack(spacing: 10) {
                    configuration.label
                        .fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 4)
                    Image(systemName: "chevron.right")
                        .font(.system(size: 12, weight: .semibold))
                        .rotationEffect(.degrees(configuration.isExpanded ? 90 : 0))
                        .accessibilityHidden(true)
                }
                .foregroundStyle(AssistantTheme.inkMuted(for: colorScheme))
                .frame(minHeight: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityValue(configuration.isExpanded ? "Expanded" : "Collapsed")
            if configuration.isExpanded {
                configuration.content.padding(.top, 8)
                    .transition(.opacity)
            }
        }
    }
}

/// A failed read is a recoverable state, never an endless loading indicator or
/// an empty result. The last good content can remain below this quiet panel.
struct AssistantLoadFailureState: View {
    let title: String
    let message: String
    let retry: () -> Void
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        VStack(alignment: .leading, spacing: AssistantTheme.cardContentSpacing) {
            Label(title, systemImage: "exclamationmark.circle")
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(AssistantTheme.ink(for: colorScheme))
            Text(message)
                .font(.subheadline)
                .foregroundStyle(AssistantTheme.inkMuted(for: colorScheme))
                .fixedSize(horizontal: false, vertical: true)
            Button("Try again", systemImage: "arrow.clockwise", action: retry)
                .buttonStyle(AssistantActionButtonStyle(kind: .secondary))
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .assistantPanel(in: colorScheme)
        .accessibilityElement(children: .contain)
    }
}

struct AssistantLoadingState: View {
    let title: String
    var grouped = false
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        Group {
            if grouped {
                GeometryReader { geometry in
                    let available = max(0, geometry.size.width - 48)
                    let titleFill = colorScheme == .dark ? Color(hex: 0x48534B) : Color(hex: 0xDDE6DF)
                    ZStack(alignment: .topLeading) {
                        Capsule().fill(titleFill).frame(width: min(112, available), height: 12).offset(x: 24, y: 24)
                        AssistantDivider(strong: true).offset(y: 71)
                        ForEach(0..<3) { index in
                            Capsule().fill(titleFill).frame(width: min(220, available), height: 12)
                                .offset(x: 24, y: CGFloat(96 + index * 76))
                            Capsule().fill(AssistantTheme.sunken(for: colorScheme)).frame(width: min(144, available), height: 8)
                                .offset(x: 24, y: CGFloat(120 + index * 76))
                            if index < 2 {
                                AssistantDivider().frame(width: available).offset(x: 24, y: CGFloat(150 + index * 76))
                            }
                        }
                    }
                }
                .frame(height: 332)
                .background(AssistantTheme.raised(for: colorScheme), in: RoundedRectangle(cornerRadius: 24))
                .clipShape(RoundedRectangle(cornerRadius: 24))
            } else {
                HStack(spacing: 8) {
                    AssistantSpinner(color: AssistantTheme.accent(for: colorScheme))
                    Text(title).assistantTextStyle(.supporting)
                }
                .frame(maxWidth: .infinity, minHeight: 44)
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(title)
    }
}

/// A recoverable form action keeps its fields and explains the failure inside
/// the presented editor, where a root-level error banner may be covered.
struct AssistantInlineFailure: View {
    let message: String
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        Label(message, systemImage: "exclamationmark.circle")
            .font(.subheadline)
            .foregroundStyle(AssistantTheme.errorInk(for: colorScheme))
            .fixedSize(horizontal: false, vertical: true)
            .accessibilityElement(children: .combine)
    }
}

/// Real proportions only: these bars compare quantities, not invented task
/// progress. Non-finite/negative values never enter layout geometry.
enum AssistantChartScale {
    static func shares(_ values: [Double]) -> [Double] {
        let valid = values.map { $0.isFinite ? max(0, $0) : 0 }
        guard let maximum = valid.max(), maximum > 0 else { return valid.map { _ in 0 } }
        let scaled = valid.map { $0 / maximum }
        let total = scaled.reduce(0, +)
        return scaled.map { $0 / total }
    }
}

struct ActivityVisualSummary {
    static let labels = ["need you", "working", "scheduled", "done", "stopped", "other"]
    let counts: [Int]

    init(statuses: [String]) {
        var counts = Array(repeating: 0, count: Self.labels.count)
        for status in statuses {
            let index: Int = switch status {
            case "waiting_approval", "waiting_budget", "waiting_estimated_cost", "needs_attention", "stuck": 0
            case "pending", "running": 1
            case "sleeping", "waiting_event": 2
            case "done": 3
            case "failed", "cancelled": 4
            default: 5
            }
            counts[index] += 1
        }
        self.counts = counts
    }
}

struct AssistantDistributionBar: View {
    let values: [Double]
    let colors: [Color]

    var body: some View {
        GeometryReader { geometry in
            let shares = AssistantChartScale.shares(values)
            HStack(spacing: 0) {
                ForEach(Array(shares.enumerated()), id: \.offset) { index, share in
                    if share > 0 {
                        Rectangle().fill(index < colors.count ? colors[index] : .secondary)
                            .frame(width: geometry.size.width * share)
                    }
                }
            }
            .clipShape(Capsule())
        }
        .frame(height: 6)
        .accessibilityHidden(true)
    }
}

struct AssistantDirectionView: View {
    let progress: String
    let nextAction: String
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            if !progress.isEmpty {
                row("Latest", text: progress, symbol: "text.alignleft", next: false)
                    .background(alignment: .topLeading) {
                        if !nextAction.isEmpty {
                            GeometryReader { geometry in
                                // Join the two 24pt glyph centers, even when text wraps.
                                Rectangle().fill(AssistantTheme.accent(for: colorScheme).opacity(0.16))
                                    .frame(width: 1, height: geometry.size.height + 12)
                                    .offset(x: 12, y: 12)
                            }
                            .allowsHitTesting(false).accessibilityHidden(true)
                        }
                    }
            }
            if !nextAction.isEmpty { row("Next step", text: nextAction, symbol: "arrow.turn.down.right", next: true) }
        }
        .padding(.leading, 2)
    }

    private func row(_ title: String, text: String, symbol: String, next: Bool) -> some View {
        HStack(alignment: .top, spacing: 10) {
            Image(systemName: symbol).font(.system(size: 11, weight: .semibold))
                .foregroundStyle(next ? AssistantTheme.accent(for: colorScheme) : AssistantTheme.inkMuted(for: colorScheme))
                .frame(width: 24, height: 24)
                .background(AssistantTheme.sunken(for: colorScheme), in: Circle())
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 4) {
                Text(title).font(.caption.weight(.semibold))
                    .foregroundStyle(next ? AssistantTheme.accent(for: colorScheme) : AssistantTheme.inkMuted(for: colorScheme))
                Text((try? AttributedString(markdown: text,
                    options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace))) ?? AttributedString(text))
                    .font(.subheadline).fixedSize(horizontal: false, vertical: true)
            }
        }
    }
}

/// Shared 24pt SF Symbol slot. Semantic tint belongs to the surrounding context.
struct AssistantGlyph: View {
    enum Variant {
        case card
        case inline
    }

    let systemName: String
    let tint: Color
    var variant: Variant = .card
    /// Document and chat rows sit the glyph on a neutral sunken tile rather
    /// than a tint wash.
    var sunkenBackground = false

    @Environment(\.colorScheme) private var colorScheme

    private var side: CGFloat { 24 }

    var body: some View {
        Image(systemName: systemName)
            // Adjacent semantic text carries Dynamic Type and the accessible label.
            .font(.system(size: 20, weight: .regular))
            .foregroundStyle(tint)
            .frame(width: side, height: side)
    }
}

/// Figma Card / Empty state: centered title and guidance on a shared surface.
struct AssistantEmptyState: View {
    let title: String
    let systemImage: String
    let description: String?

    init(_ title: String, systemImage: String, description: String? = nil) {
        self.title = title
        self.systemImage = systemImage
        self.description = description
    }

    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        VStack(spacing: 8) {
            Text(title).assistantTextStyle(.heading)
                .foregroundStyle(AssistantTheme.ink(for: colorScheme))
            if let description {
                Text(description).assistantTextStyle(.body)
                    .foregroundStyle(AssistantTheme.inkMuted(for: colorScheme))
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .multilineTextAlignment(.center)
        .padding(24)
        .frame(maxWidth: .infinity)
        .background(AssistantTheme.raised(for: colorScheme), in: RoundedRectangle(cornerRadius: 24))
        .accessibilityElement(children: .combine)
    }
}

/// Quiet overflow affordance shared by cards and settings rows.
struct AssistantActionMenuLabel: View {
    var isUpdating = false
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        Group {
            if isUpdating {
                ProgressView().controlSize(.small)
            } else {
                Image(systemName: "ellipsis")
                    .font(.body.weight(.semibold))
                    .foregroundStyle(AssistantTheme.inkMuted(for: colorScheme))
            }
        }
        .frame(width: 44, height: 44)
        .contentShape(Rectangle())
    }
}

struct AssistantTactileButtonStyle: ButtonStyle {
    let reduceMotion: Bool
    var pressedScale: CGFloat = 0.98

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .opacity(configuration.isPressed ? 0.86 : 1)
    }
}

enum AssistantActionButtonKind {
    case primary
    case secondary
    case neutral
    case destructive
}

/// The action language for assistant submenu pages. These controls use the
/// same recessed paper and rounded geometry as the cards they sit inside,
/// with compact padding by default and every target at least 44 points tall.
struct AssistantActionButtonStyle: ButtonStyle {
    let kind: AssistantActionButtonKind
    var compact = true
    var fillsWidth = false
    var confirming = false
    var minimumHeight: CGFloat = 44

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.isEnabled) private var isEnabled

    func makeBody(configuration: Configuration) -> some View {
        let shape = RoundedRectangle(cornerRadius: 12, style: .continuous)
        configuration.label
            .labelStyle(.titleAndIcon)
            .assistantTextStyle(.button)
            .padding(.horizontal, 16)
            .padding(.vertical, compact ? 8 : 16)
            .frame(minWidth: 44, maxWidth: fillsWidth ? .infinity : nil,
                   minHeight: max(minimumHeight, compact ? 44 : 56))
            .foregroundStyle(isEnabled ? (confirming ? Color.white : foregroundColor) : AssistantTheme.disabledText(for: colorScheme))
            .background(isEnabled ? (confirming ? AssistantTheme.notificationBadge : backgroundColor(pressed: configuration.isPressed)) : AssistantTheme.disabledControl(for: colorScheme), in: shape)
            .contentShape(shape)
    }

    private var foregroundColor: Color {
        switch kind {
        case .primary: AssistantTheme.onPrimary(for: colorScheme)
        case .neutral: AssistantTheme.ink(for: colorScheme)
        case .secondary: AssistantTheme.accent(for: colorScheme)
        case .destructive: AssistantTheme.errorInk(for: colorScheme)
        }
    }

    private func backgroundColor(pressed: Bool) -> Color {
        switch kind {
        case .primary:
            pressed ? AssistantTheme.primaryPressed(for: colorScheme) : AssistantTheme.accent(for: colorScheme)
        case .secondary:
            pressed ? AssistantTheme.secondaryPressed(for: colorScheme) : AssistantTheme.primaryMuted(for: colorScheme)
        case .neutral:
            AssistantTheme.sunken(for: colorScheme)
        case .destructive:
            AssistantTheme.errorSurface(for: colorScheme)
        }
    }
}


/// An expired confirmation can never execute, even if its reset task was suspended.
struct AssistantConfirmationState {
    static let lifetime: TimeInterval = 8
    private(set) var expiresAt: Date?

    mutating func tap(now: Date = .now) -> Bool {
        if let expiresAt, now < expiresAt {
            reset()
            return true
        }
        expiresAt = now.addingTimeInterval(Self.lifetime)
        return false
    }

    mutating func reset() { expiresAt = nil }
}

/// Reserve the actual uncompressed symbol extents at the inherited font size.
/// Every state shares this slot; a scaled symbol cannot paint into its label gap.
struct AssistantIntrinsicActionGlyph: View {
    let systemImage: String
    var working = false
    static let reservedSymbols = ["arrow.clockwise", "pause.fill", "play.fill", "trash", "checkmark"]
#if DEBUG
    var intrinsicLayoutReporter: (@MainActor (String, CGRect) -> Void)? = nil

    func reportingIntrinsicLayout(_ report: (@MainActor (String, CGRect) -> Void)?) -> Self {
        var copy = self
        copy.intrinsicLayoutReporter = report
        return copy
    }
#endif

    var body: some View {
        ZStack {
            ForEach(Array((Self.reservedSymbols + [systemImage]).enumerated()), id: \.offset) { symbol in
                intrinsic(Image(systemName: symbol.element), id: symbol.element).hidden()
            }
            intrinsic(ProgressView().controlSize(.small), id: "spinner").hidden()
            Image(systemName: systemImage).fixedSize().opacity(working ? 0 : 1)
            if working { ProgressView().controlSize(.small).fixedSize() }
        }
        .fixedSize()
    }

    private func intrinsic<Content: View>(_ content: Content, id: String) -> some View {
        content.fixedSize()
#if DEBUG
            .background {
                if intrinsicLayoutReporter != nil {
                    GeometryReader { geometry in
                        Color.clear
                            .onAppear { intrinsicLayoutReporter?(id, geometry.frame(in: .global)) }
                            .onChange(of: geometry.frame(in: .global)) { _, frame in intrinsicLayoutReporter?(id, frame) }
                    }
                }
            }
#endif
    }
}

/// Keep confirmation at the original touch target. Every label the button can
/// show reserves the same space, so arming never moves this button or its
/// neighbours under the finger.
///
/// That reservation is why the confirmation word is short. Spelling the action
/// out again — "Confirm delete source" against a "Delete source" title — sized
/// every destructive button to a string it shows for at most eight seconds,
/// leaving the resting label adrift in a box half again too wide. The armed
/// state is already carried by the checkmark glyph and, for destructive
/// actions, a filled red surface; VoiceOver still hears the full phrase.
struct AssistantConfirmationButton: View {
    let title: String
    var confirmationTitle: String
    var systemImage: String = "trash"
    var kind: AssistantActionButtonKind = .destructive
    var hint: String = ""
    var compact = true
    var fillsWidth = false
    var minimumHeight: CGFloat = 44
    var reservedWidthLabels: [String] = []
    var checksIntrinsicWidth = false
    var centersReservedGroup = false
    var prepare: (() async -> Bool)?
#if DEBUG
    var debugLayoutReporter: (@MainActor (String, CGRect) -> Void)? = nil
    var debugConfirmationLabelReporter: (@MainActor (String) -> Void)? = nil
#endif
    let action: () async -> Void

    @ScaledMetric(relativeTo: .subheadline) private var reservedIconTextSpacing: CGFloat = 8
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.isEnabled) private var isEnabled
    @State private var confirmation = AssistantConfirmationState()
    @State private var working = false
    @State private var visible = false

    init(_ title: String, confirmationTitle: String? = nil, systemImage: String = "trash",
         kind: AssistantActionButtonKind = .destructive, hint: String = "",
         compact: Bool = true, fillsWidth: Bool = false, minimumHeight: CGFloat = 44,
         reservedWidthLabels: [String] = [], checksIntrinsicWidth: Bool = false,
         centersReservedGroup: Bool = false,
         prepare: (() async -> Bool)? = nil,
         action: @escaping () async -> Void) {
        self.title = title
        self.confirmationTitle = confirmationTitle ?? Self.defaultConfirmationTitle
        self.systemImage = systemImage
        self.kind = kind
        self.hint = hint
        self.compact = compact
        self.fillsWidth = fillsWidth
        self.minimumHeight = minimumHeight
        self.reservedWidthLabels = reservedWidthLabels
        self.checksIntrinsicWidth = checksIntrinsicWidth
        self.centersReservedGroup = centersReservedGroup
        self.prepare = prepare
        self.action = action
    }

#if DEBUG
    func reportingLayout(_ report: (@MainActor (String, CGRect) -> Void)?) -> Self {
        var copy = self
        copy.debugLayoutReporter = report
        return copy
    }

    /// Layout fixture only: mount the real armed branch without a gesture or
    /// action. This does not establish tap or accessibility activation behavior.
    func initiallyArmedForLayoutReview() -> Self {
        var copy = self
        copy._confirmation = State(initialValue: AssistantConfirmationState(expiresAt: .distantFuture))
        return copy
    }

    func reportingConfirmationLabel(_ report: (@MainActor (String) -> Void)?) -> Self {
        var copy = self
        copy.debugConfirmationLabelReporter = report
        return copy
    }
#endif

    static let defaultConfirmationTitle = "Confirm?"

    private var armed: Bool { confirmation.expiresAt != nil }

    /// What VoiceOver hears. The visible confirmation word is deliberately
    /// terse; the spoken one still names the action being confirmed.
    private var spokenConfirmation: String {
        confirmationTitle == Self.defaultConfirmationTitle
            ? "Confirm \(title.lowercased())"
            : confirmationTitle
    }

    var body: some View {
#if DEBUG
        let debugAccessibilityLabel = working ? "Working" : armed ? spokenConfirmation : title
#endif
        Button {
            guard !working, isEnabled else { return }
            if !armed, let prepare {
                working = true
                Task {
                    let ready = await prepare()
                    working = false
                    if ready, visible, isEnabled, scenePhase == .active { _ = confirmation.tap() }
                }
                return
            }
            if confirmation.tap() {
                working = true
                Task {
                    await action()
                    working = false
                }
            }
        } label: {
            if centersReservedGroup {
                ZStack {
                    ForEach(Array(([title, confirmationTitle] + reservedWidthLabels).enumerated()), id: \.offset) { reservation in
                        HStack(spacing: reservedIconTextSpacing) {
                            AssistantIntrinsicActionGlyph(systemImage: systemImage, working: reservation.element == "Working…")
                            Text(reservation.element)
                        }
                        .hidden()
                    }
                    let glyph = AssistantIntrinsicActionGlyph(systemImage: armed ? "checkmark" : systemImage, working: working)
#if DEBUG
                        .reportingIntrinsicLayout(debugLayoutReporter.map { report in
                            { symbol, frame in report("intrinsic.\(symbol)", frame) }
                        })
#endif
                    let text = Text(armed && !working ? confirmationTitle : title)
                        .fixedSize(horizontal: checksIntrinsicWidth, vertical: true)
#if DEBUG
                    let visibleGlyph = debugMeasured(glyph, component: "glyph")
                    let visibleText = debugMeasured(text, component: "text")
#else
                    let visibleGlyph = glyph
                    let visibleText = text
#endif
                    let visibleGroup = HStack(spacing: reservedIconTextSpacing) {
                        visibleGlyph
                        visibleText
                    }
#if DEBUG
                    debugMeasured(visibleGroup, component: "group")
#else
                    visibleGroup
#endif
                }
                .fixedSize(horizontal: checksIntrinsicWidth, vertical: true)
            } else {
                let glyph = ZStack {
                    Image(systemName: armed ? "checkmark" : systemImage)
                        .opacity(working ? 0 : 1)
                    if working { ProgressView().controlSize(.small) }
                }
                .frame(width: 16)
                let text = ZStack {
                        Text(title).hidden()
                        Text(confirmationTitle).hidden()
                        // Default callers reserve only the resting and confirmation labels.
                        Text(armed && !working ? confirmationTitle : title)
                }
                .fixedSize(horizontal: false, vertical: true)
#if DEBUG
                let visibleGlyph = debugMeasured(glyph, component: "glyph")
                let visibleText = debugMeasured(text, component: "text")
#else
                let visibleGlyph = glyph
                let visibleText = text
#endif
                let visibleGroup = HStack(spacing: 8) {
                    visibleGlyph
                    visibleText
                }
#if DEBUG
                debugMeasured(visibleGroup, component: "group")
#else
                visibleGroup
#endif
            }
        }
        .buttonStyle(AssistantActionButtonStyle(kind: kind, compact: compact, fillsWidth: fillsWidth,
            confirming: armed && kind == .destructive, minimumHeight: minimumHeight))
        .disabled(working)
#if DEBUG
        .accessibilityLabel(debugAccessibilityLabel)
        .onAppear { debugConfirmationLabelReporter?(debugAccessibilityLabel) }
        .onChange(of: debugAccessibilityLabel) { _, label in debugConfirmationLabelReporter?(label) }
#else
        .accessibilityLabel(working ? "Working" : armed ? spokenConfirmation : title)
#endif
        .accessibilityHint(armed ? "Tap again to confirm. \(hint)" : "Requires two taps. \(hint)")
        .accessibilityAction(.escape) { confirmation.reset() }
        .task(id: confirmation.expiresAt) {
            guard confirmation.expiresAt != nil else { return }
            do { try await Task.sleep(for: .seconds(AssistantConfirmationState.lifetime)) }
            catch { return }
            confirmation.reset()
        }
        .onChange(of: scenePhase) { _, phase in
            if phase != .active { confirmation.reset() }
        }
        .onChange(of: isEnabled) { _, enabled in
            if !enabled { confirmation.reset() }
        }
        .onAppear { visible = true }
        .onDisappear {
            visible = false
            confirmation.reset()
        }
    }

#if DEBUG
    @ViewBuilder
    private func debugMeasured<Content: View>(_ content: Content, component: String) -> some View {
        if debugLayoutReporter != nil {
            content.background { debugFrame(component) }
        } else {
            content
        }
    }

    private func debugFrame(_ component: String) -> some View {
        GeometryReader { geometry in
            Color.clear
                .onAppear {
                    debugLayoutReporter?(component, geometry.frame(in: .global))
                }
                .onChange(of: geometry.frame(in: .global)) { _, frame in
                    debugLayoutReporter?(component, frame)
                }
        }
    }
#endif
}
