# Assistant iOS Figma contract

The implementation follows [AI-Bot](https://www.figma.com/design/mgdTJMytJkofufoHz6nZhq/AI-Bot), Library `7:11`, Screens `874:2717`, inspected November 14, 2026. The supplied screen instances explicitly select Light. Their example content describes presentation; the app continues to display its actual records and operation states.

## Shared foundations

`Design/AssistantTheme.swift` and `Design/FigmaDesignSystem.swift` own the native design language. The source variables, IDs and resolved modes are retained in [figma-tokens.json](figma-tokens.json).

- Page gutter and card spacing: 16 pt. Dialog section padding: 24 pt.
- Main card radius: 24 pt. Fields and buttons: 12 pt. Composer: 30 pt.
- SF Pro: body 16/24, supporting 14/20, caption 12/16, heading 20/28, large title 30/36. Navigation is 17/24 semibold; buttons are 15/20 semibold.
- Code uses bundled Roboto Mono Regular, 14/20. Its OFL license ships with the font.
- Title separators use `border`; row and action separators use `border/card`. Calendar section boundaries retain the source's 4 pt divider rhythm.
- Icon slots are 24 pt; native SF Symbols are addressed by name. Toolbar and composer actions have 44 pt targets.
- Search uses `660:2458`: 52 pt minimum height, 24 pt corners, flat fill and a transient 2 pt focus outline. Its downloaded plain clear X retains a 44 pt target.
- Switch `196:590` / `196:598`: 64 × 44 pt target, 52 × 32 pt track and 28 pt thumb. Off uses `control-neutral` (#636F67 Light, #A5B1A9 Dark); the thumb uses `on-primary` and On uses the current mode's `primary`.
- Scrolling filter contents stay masked inside the stationary rounded track, with a persistent 4 pt inset. Activity counts, empty guidance, browsing actions and discovery status stay inside the Activity dialog. Security reviews use the same 24 pt header/content insets.
- Fields have 20 pt horizontal and 16 pt vertical padding with a 56 pt minimum height. Error guidance shares a continuous 10% red fill, 25% red separator and solid 2 pt red outline.
- No app-drawn device bezels, status indicators, home indicator or drag mark are imported. The hidden menu mark retains its gesture target.

Shared components include grouped sections, rows, fields, segmented answers, buttons and navigation controls. Labeled fields observe descendant keyboard focus for the 2 pt primary outline. Shared native text and secure controls bind prompts to `text-muted` while preserving the caller’s editing, focus and submission modifiers. Native scrolling, text editing, selection, keyboard behavior, swipe actions and recovery controls remain owned by their existing flows. Custom Back styling retains UIKit's interactive edge-pop behavior through a scoped delegate.

Following the owner's physical-device feedback, toolbar controls use native iOS Liquid Glass rather than the original flat green disks. The composer retains its green Theme tint with a subtle native glass surface; Reduce Transparency uses an opaque green background. These are explicit owner-requested refinements to the source presentation.

Further owner refinements keep draft/working/loading guidance within a Dialog or response footer; Jump to latest uses solid black and the owner-requested native system subheadline type, matching the foreground crown's system typography without custom tracking. Conversation card details are shown inline rather than in redundant Details dropdowns. Required decisions, sensitive-value controls, source privacy controls and functional pagination retain their actions. Briefing event rows separate muted 14/20 times from semibold 16/24 titles, use the same 24 pt text/icon guide, and retain full addresses and uncertainty text.

Address rows open Apple Maps. Inline native maps reuse Map / Preview `62:20401`: 172 pt height, 12 pt corners, within the Dialog's 24 pt content guide. Unmatched or ambiguous address searches retain an Open in Apple Maps fallback rather than selecting an arbitrary pin. Map search results do not establish calendar identity. Calendar conflict cards collapse only the copies of one event that the server already grouped; source calendar records are not merged. The displayed representative retains its own title/address, combined calendar attribution, and any earlier source start. Ungrouped events remain separate entries. The iPhone does not yet call the calendar duplicate matcher; that client lands separately.

Utility introductions, counts and actions use shared Dialogs. Time zone and language/region selection use searchable native lists, with readable names and retained canonical identifiers. Costs shows spent usage, reservation estimates and their combined budget exposure separately; a waiting-task count does not establish which limit blocked a task, and held estimates are not confirmed provider charges.

## Design source mapping

| Native presentation                                      | Figma reference                                    |
| -------------------------------------------------------- | -------------------------------------------------- |
| New conversation / chat / menu                           | `879:3648`, `879:2476`, `879:2622`                 |
| Composer form / follow-up / approval / attention         | `879:2900`, `879:3070`, `879:3141`, `879:3260`     |
| Compact jump to latest                                   | `910:16951`, `1382:16734`                          |
| Dialog base / fields / spinner                           | `491:2941`, `1065:17749`, `1175:2908`              |
| Calendar / reminder / weather                            | `18:5`, `8:269`, `18:46`                           |
| Results / generated card / briefing / scoreboard / route | `18:82`, `18:325`, `18:271`, `18:292`, `18:306`    |
| Activity / approvals / goals / new goal                  | `882:3424`, `882:3866`, `882:4894`, `882:4983`     |
| Memory / library / people                                | `882:6312`, `882:6449`, `882:7739`                 |
| Map / new connection                                     | `883:6738`, `883:7226`                             |
| More / settings / tools / providers                      | `883:9883`, `883:10624`, `883:10694`, `883:11069`  |
| Talk states                                              | `883:11633`, `883:11668`, `883:11703`, `883:11738` |
| Connecting / onboarding / rejected key                   | `884:11807`, `884:11846`, `884:12073`              |

Detailed utility screens reuse these foundations while retaining the app's existing record editing, permission, operation recovery, source coverage and billing-evidence controls. Illustrative map placeholders do not replace actual relationship or location data.

## Light and Dark modes

The app follows the Theme collection's Light (`8:2`) and Dark (`14:0`) settings. Aliases retain the selected mode through the entire chain: for example, Dark `border/card` → Dark `border` → Palette `#48534B`; Dark `chat-card` → Dark `surface` → Palette `#2D352F`. Cross-collection palette aliases use the Palette collection's base mode.

Dark utility canvas and muted fields are `#181F1A`, cards are `#2D352F`, and both title and row/card borders use `#48534B`. Text is white, muted text is `#C7D1CA`, and primary is `#6DC397`. Secondary pressed controls use `#0E271B`; disabled controls use `#181F1A` with `#C7D1CA` labels. These are resolved Figma values, not a separate app palette. New installs default to Light; a saved appearance choice remains intact.

An earlier export incorrectly used a referenced Theme variable's default Light mode when following Dark aliases. That produced pale borders and control states and falsely suggested that the Dark card and canvas needed overrides. The snapshot now preserves the selected mode for nested aliases.

## Assets and motion

Downloaded SVGs are retained in `Design/SourceAssets` and embedded as vector-preserving image sets. [The asset manifest](../Assistant/Design/SourceAssets/manifest.json) records their hashes and the spinner timeline. Loading rotates clockwise through two turns over two seconds, linearly and continuously. Reduce Motion keeps it stationary with the same loading label. Talk uses the provided Quiet field SVG as a template tinted by `primary-muted`, preserving the source’s 50% opacity and 80 pt size, plus the state-specific bar geometry. Its primary action label uses `on-primary`; Close uses `chat-text`.

## Verification boundaries

`AssistantMarkdownTests` checks bundled vector/font availability and the fixed dialog content guide. Connection tests cover rejected-key replacement and authentication-error classification. The native visual harness captures production SwiftUI views through fixture-only transport in Light, Dark and large text. Event review checks real frame guides, action targets and native text-renderer bounds, including long times and time zones.

A build proves compilation. Fixture renders and model tests do not prove physical gestures, VoiceOver focus, live persistence, provider billing or an installed production release. Keep those claims separate when recording validation results.

The later phone feedback normalizes standalone status Dialogs to 24 pt on every side, aligns single-line header text in a 24 pt slot, extends Briefing event dividers to the card edges with equal 24 pt space before/after, and gives approved-request headers/disclosure rows the same 72 pt default height. Billing coverage warnings use the existing recessed panel (16 pt inset and sunken surface); no separately named Nested Block component was returned by the library search.

Briefing day labels use the primary 16/24 semibold title style. Today/Tomorrow boundaries use a full-width strong divider with 24 pt on both sides; time-category labels retain muted 14/20 type. Existing formatted briefings use their supplied date/day/time text for AI comparison without inventing a year or time zone. Accepted groups also require a revised lead that preserves unrelated notices. Only the fully matched pair's redundant overlap note is removed; unresolved conflicts remain. Assessment starts only for a visible card and is scoped to its exact content, owner and connection.
