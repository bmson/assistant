import SwiftUI

/// Connect two existing people using their graph identities, not contact IDs.
struct PersonScopedConnectionsScreen: View {
  let personID: String
  @Environment(AppModel.self) private var model
  @Environment(\.colorScheme) private var colorScheme
  @State private var source: RelationshipGraphNode?
  @State private var target: RelationshipGraphNode?
  @State private var selectedPersonID: String?
  @State private var sourceLoading = true
  @State private var targetLoading = false
  @State private var sourceError: String?
  @State private var targetError: String?
  @State private var peopleLoading = false
  @State private var query = ""
  @State private var predicate = ""
  @State private var note = ""
  @State private var saving = false
  @State private var saveUnconfirmed = false
  @State private var saved = false
  @State private var receiptID: String?
  @State private var submittedSourceID: String?
  @State private var submittedTargetID: String?
  @State private var submittedPredicate: String?
  @State private var sessionVersion = -1
  @State private var inspecting: PersonRelationSummary?
  @FocusState private var searchFocused: Bool

  private var candidates: [PersonSummary] {
    let needle = query.trimmingCharacters(in: .whitespacesAndNewlines)
    return model.people.filter {
      $0.id != personID && !$0.id.hasPrefix("local:") &&
        (needle.isEmpty || $0.name.localizedStandardContains(needle) || $0.relationship.localizedStandardContains(needle))
    }.sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
  }

  private var options: [(id: String, label: String)] {
    KnowledgeConnectionEditor.relationshipOptions(subjectKind: "person", objectKind: "person")
  }

  var body: some View {
    AssistantEditor {
      if let card = model.personCards[personID], !card.relations.isEmpty {
        AssistantGroupedSection(title: "Recorded relationships", padded: false) {
          ForEach(Array(card.relations.enumerated()), id: \.element.id) { index, relation in
            if index > 0 { AssistantDivider() }
            Button { inspecting = relation } label: {
              AssistantRow(title: relation.sentence,
                           detail: relation.unreviewed ? "Not yet confirmed" : relation.span,
                           showsChevron: true)
            }.buttonStyle(.plain)
          }
        }
      }

      if sourceLoading {
        AssistantGroupedSection {
          AssistantLoadingState(title: "Loading this person’s connections")
        }
      } else if let sourceError {
        AssistantGroupedSection(title: "Couldn’t open connections") {
          Text(sourceError).assistantTextStyle(.supporting)
          Button("Try again") { Task { await loadSource(version: sessionVersion) } }
            .buttonStyle(AssistantActionButtonStyle(kind: .secondary))
        }
      } else if let source {
        AssistantGroupedSection(title: "Connect \(source.label)") {
          Text("Choose another person, then describe how they are connected.")
            .assistantTextStyle(.supporting).foregroundStyle(AssistantTheme.inkMuted(for: colorScheme))
          HStack(spacing: 8) {
            Image(systemName: "magnifyingglass").accessibilityHidden(true)
            TextField(text: $query, prompt: Text("Search people").foregroundColor(AssistantTheme.inkMuted(for: colorScheme))) {
              Text("Search people")
            }
            .assistantTextStyle(.body)
            .focused($searchFocused)
            if !query.isEmpty {
              Button { query = "" } label: { AssistantSearchClearGlyph() }
                .accessibilityLabel("Clear search").frame(minWidth: 44, minHeight: 44)
            }
          }.assistantSearchSurface(isFocused: searchFocused)
          if peopleLoading {
            ProgressView("Loading people")
          } else if !model.peopleLoaded {
            Text("People couldn’t be loaded.").assistantTextStyle(.supporting)
            Button("Try again") { Task { await loadPeople() } }
          } else if candidates.isEmpty {
            Text("No matching people in the loaded list.").assistantTextStyle(.supporting)
          } else {
            ForEach(candidates) { person in
              Button { choose(person) } label: {
                HStack(spacing: 8) {
                  VStack(alignment: .leading, spacing: 4) {
                    Text(person.name).assistantTextStyle(.body)
                    if !person.relationship.isEmpty {
                      Text(person.relationship).assistantTextStyle(.supporting)
                        .foregroundStyle(AssistantTheme.inkMuted(for: colorScheme))
                    }
                  }
                  Spacer(minLength: 8)
                  if selectedPersonID == person.id {
                    Image(systemName: "checkmark").accessibilityHidden(true)
                  } else {
                    Image(systemName: "chevron.right").accessibilityHidden(true)
                  }
                }
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                .contentShape(Rectangle())
              }
              .buttonStyle(.plain)
              .disabled(saving || saveUnconfirmed || saved || targetLoading)
              .accessibilityValue(selectedPersonID == person.id ? "Selected" : "")
            }
          }
          if model.peoplePagination?.hasMore == true {
            Button(model.peoplePageLoading ? "Loading more people…" : "Load more people") {
              Task { _ = await model.loadMorePeople() }
            }
            .disabled(model.peoplePageLoading || saving || saveUnconfirmed || saved)
          }
          if let error = model.peoplePageError {
            Text(error).assistantTextStyle(.supporting).foregroundStyle(AssistantTheme.inkMuted(for: colorScheme))
          }
        }

        if targetLoading {
          AssistantGroupedSection { ProgressView("Opening person…") }
        }
        if let targetError {
          AssistantGroupedSection { Text(targetError).assistantTextStyle(.supporting) }
        }
        if let target {
          relationshipSection(source: source, target: target)
        }
      }
    }
    .navigationTitle("Connections")
    .assistantSubmenuChrome()
    .task(id: model.activityConnectionVersion) {
      let version = model.activityConnectionVersion
      if sessionVersion != version {
        sessionVersion = version
        source = nil; target = nil; selectedPersonID = nil; predicate = ""; note = ""; query = ""
        sourceLoading = true; sourceError = nil; targetError = nil; targetLoading = false; inspecting = nil
        saving = false; saveUnconfirmed = false; saved = false; receiptID = nil
        submittedSourceID = nil; submittedTargetID = nil; submittedPredicate = nil
      }
      if source == nil && sourceError == nil { await loadSource(version: version) }
      guard !Task.isCancelled, sessionVersion == version else { return }
      if model.personCards[personID] == nil { await model.loadPersonCard(id: personID) }
      guard !Task.isCancelled, sessionVersion == version else { return }
      if !model.peopleLoaded { await loadPeople() }
#if DEBUG
      if ProcessInfo.processInfo.environment["ASSISTANT_VISUAL_REVIEW"] == "1",
         URLComponents(string: model.serverURL)?.host == "127.0.0.1",
         let id = ProcessInfo.processInfo.environment["ASSISTANT_VISUAL_REVIEW_PERSON_TARGET"],
         let person = candidates.first(where: { $0.id == id }) {
        choose(person)
      }
#endif
    }
#if DEBUG
    .onChange(of: target?.id) { _, id in
      if id != nil, ProcessInfo.processInfo.environment["ASSISTANT_VISUAL_REVIEW"] == "1",
         URLComponents(string: model.serverURL)?.host == "127.0.0.1",
         let value = ProcessInfo.processInfo.environment["ASSISTANT_VISUAL_REVIEW_RELATIONSHIP"],
         options.contains(where: { $0.id == value }) { predicate = value }
    }
#endif
    .refreshable { await model.loadPersonCard(id: personID); await loadPeople() }
    .sheet(item: $inspecting) { relation in
      NavigationStack {
        PersonRelationshipEvidenceScreen(evidence: relation) {
          await model.refreshPersonEvidence(id: personID)
        }
      }
    }
  }

  private var relationshipLabel: String {
    options.first(where: { $0.id == predicate })?.label ?? "Choose a relationship"
  }

  private var relationshipMenu: some View {
    Menu {
      ForEach(options, id: \.id) { option in
        relationshipOption(id: option.id, label: option.label)
      }
    } label: {
      AssistantField("Relationship") {
        Text(relationshipLabel)
          .frame(maxWidth: .infinity, alignment: .leading)
          .foregroundStyle(predicate.isEmpty ? AssistantTheme.inkMuted(for: colorScheme) : AssistantTheme.ink(for: colorScheme))
      }
    }
    .buttonStyle(.plain)
    .accessibilityLabel("Relationship")
    .accessibilityValue(options.first(where: { $0.id == predicate })?.label ?? "Not selected")
    .disabled(saving || saveUnconfirmed || saved)
  }

  private func relationshipOption(id: String, label: String) -> some View {
    Button { predicate = id } label: {
      if predicate == id { Label(label, systemImage: "checkmark") }
      else { Text(label) }
    }
  }

  private func relationshipSection(source: RelationshipGraphNode, target: RelationshipGraphNode) -> some View {
    AssistantGroupedSection(title: "Relationship") {
      Text("\(source.label) → \(target.label)").assistantTextStyle(.body)
      relationshipMenu
      AssistantField("Note (optional)") {
        AssistantTextField("How you know", text: $note, axis: .vertical).lineLimit(1...4)
      }
      .disabled(saving || saveUnconfirmed || saved)
      if !predicate.isEmpty {
        Text(KnowledgeConnectionEditor.previewSentence(subject: source.label, predicate: predicate, objectLabel: target.label))
          .assistantTextStyle(.supporting).foregroundStyle(AssistantTheme.inkMuted(for: colorScheme))
      }
      if saving { ProgressView("Saving connection…") }
      if saved {
        Label("Connection saved and checked", systemImage: "checkmark.circle")
        Button("Add another connection") {
          self.target = nil; selectedPersonID = nil; predicate = ""; note = ""; saved = false; receiptID = nil
        }.buttonStyle(AssistantActionButtonStyle(kind: .secondary))
      }
      if saveUnconfirmed {
        Text("The save could not be confirmed. Check the recorded connections before trying to add it again.")
          .assistantTextStyle(.supporting)
        if receiptID != nil {
          Button("Check this save") { Task { await checkReceipt(version: sessionVersion) } }
            .buttonStyle(AssistantActionButtonStyle(kind: .secondary))
            .disabled(saving)
        } else {
          Button("Refresh recorded connections") { Task { await model.loadPersonCard(id: personID) } }
            .buttonStyle(AssistantActionButtonStyle(kind: .secondary))
        }
      }
      Button("Save connection") { save(source: source, target: target) }
        .buttonStyle(AssistantActionButtonStyle(kind: .primary, fillsWidth: true))
        .disabled(predicate.isEmpty || saving || saveUnconfirmed || saved || source.id == target.id)
    }
  }
  private func loadPeople() async {
    guard !peopleLoading else { return }
    peopleLoading = true
    await model.loadPeople()
    peopleLoading = false
  }

  private func node(for contactID: String) async -> RelationshipGraphNode? {
    guard let graph = await model.relationshipGraph(personID: contactID) else { return nil }
    let matches = graph.nodes.filter { $0.contactId == contactID && $0.kind == "person" }
    return matches.count == 1 ? matches[0] : nil
  }

  private func loadSource(version: Int) async {
    sourceLoading = true; sourceError = nil
    let found = await node(for: personID)
    guard version == model.activityConnectionVersion, !Task.isCancelled else { return }
    source = found; sourceLoading = false
    if found == nil { sourceError = "This person’s graph identity could not be verified. Refresh and try again." }
  }

  private func choose(_ person: PersonSummary) {
    let version = sessionVersion
    selectedPersonID = person.id; target = nil; targetError = nil; predicate = ""; targetLoading = true
    Task {
      let found = await node(for: person.id)
      guard version == model.activityConnectionVersion, selectedPersonID == person.id else { return }
      targetLoading = false
      if let found, found.id != source?.id { target = found }
      else { targetError = "This person’s graph identity could not be verified. Choose another person or try again." }
    }
  }

  private func save(source: RelationshipGraphNode, target: RelationshipGraphNode) {
    guard !saving, !saveUnconfirmed, !saved, !predicate.isEmpty,
          sessionVersion == model.activityConnectionVersion, source.id != target.id else { return }
    let version = sessionVersion
    let mutation = KnowledgeConnectionMutation(
      subjectLabel: source.label, subjectKind: source.kind, subjectId: source.id,
      predicate: predicate, objectLabel: target.label, objectKind: target.kind,
      objectId: target.id, note: note.trimmingCharacters(in: .whitespacesAndNewlines)
    )
    submittedSourceID = source.id; submittedTargetID = target.id; submittedPredicate = predicate
    saving = true
    Task {
      let id = await model.createKnowledgeConnectionID(mutation)
      guard version == model.activityConnectionVersion else { return }
      receiptID = id
      if id != nil { await checkReceipt(version: version) }
      else { saving = false; saveUnconfirmed = true }
    }
  }

  private func checkReceipt(version: Int) async {
    guard let id = receiptID, version == model.activityConnectionVersion else { return }
    saving = true
    let relation = await model.knowledgeRelation(id: id)
    guard version == model.activityConnectionVersion else { return }
    saving = false
    guard let relation, relation.id == id, relation.subject.id == submittedSourceID,
          relation.object.id == submittedTargetID, relation.predicate == submittedPredicate,
          relation.reviewStatus != "rejected" else {
      saveUnconfirmed = true
      return
    }
    saveUnconfirmed = false; saved = true
    model.invalidatePersonCaches()
    await model.loadPersonCard(id: personID)
    await model.loadPeople()
  }
}

/// Uses the same source-backed groups as the dossier. Directory categories
/// are never edges, and matching names never manufacture a navigation ID.
struct PeopleConnectionBranch: Identifiable {
  let group: PersonRelationGroup
  var id: String { group.id }
  var contactID: String? { group.representative.otherContactId }
  var needsReview: Bool { group.relations.contains(where: \.unreviewed) }
  var label: String {
    group.roles.isEmpty ? "Recorded connection" : group.roles.joined(separator: " · ")
  }
  var detail: String? {
    if group.roles.isEmpty { return group.representative.sentence }
    let spans = Set(group.relationshipEvidence.map(\.span).filter { !$0.isEmpty }).sorted()
    return spans.isEmpty ? nil : spans.joined(separator: " · ")
  }

  static func branches(for card: PersonCard) -> [Self] {
    PersonRelationGroup.group(
      card.relations.filter { $0.otherContactId != card.id }, personName: card.name
    )
    .map { Self(group: $0) }
    .sorted {
      let order = $0.group.representative.otherLabel.localizedStandardCompare(
        $1.group.representative.otherLabel)
      return order == .orderedSame ? $0.id < $1.id : order == .orderedAscending
    }
  }

  static func exploring(_ id: String, from trail: [String]) -> [String] {
    if let index = trail.firstIndex(of: id) { return Array(trail.prefix(index + 1)) }
    return trail + [id]
  }
}

struct PeopleConnectionsExplorer: View {
  @Environment(AppModel.self) private var model
  @Environment(\.colorScheme) private var colorScheme
  @Environment(\.dynamicTypeSize) private var dynamicTypeSize
  let people: [PersonSummary]
  @Binding var query: String
  var focusChanged: (String?) -> Void = { _ in }
  @State private var trail: [String] = []
  @State private var failed = false
  @State private var inspecting: PeopleConnectionBranch?
  @State private var outline = false

  private var focusID: String? { trail.last }

  var body: some View {
    VStack(alignment: .leading, spacing: 16) {
      if let id = focusID, query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        HStack {
          Button {
            if trail.count > 1 { trail.removeLast() } else { trail = [] }
          } label: {
            Label(trail.count > 1 ? "Previous person" : "Choose someone", systemImage: "arrow.left")
          }
          Spacer()
          if trail.count > 1 {
            Button("Start over") { trail = [] }
          }
        }
        .font(.subheadline)
        .frame(minHeight: 44)
        if let card = model.personCards[id] {
          Picker("Connection layout", selection: $outline) {
            Text("Branches").tag(false)
            Text("Tree").tag(true)
          }.pickerStyle(.segmented)
          if outline {
            PersonConnectionOutline(personId: id, ancestors: [id])
          } else {
          PeopleConnectionMap(
            card: card,
            open: { next in
              trail = PeopleConnectionBranch.exploring(next, from: trail)
            }, inspect: { inspecting = $0 }, pageChanged: { focusChanged(focusID) })
          }
          NavigationLink(value: AssistantDestination.person(id: id)) {
            Label("Open full profile", systemImage: "person.text.rectangle")
              .frame(maxWidth: .infinity, minHeight: 44)
          }
          .buttonStyle(AssistantActionButtonStyle(kind: .secondary))
        } else if failed {
          Text("Couldn’t load these connections.").font(.headline)
          Button("Try again") { Task { await load(id) } }
            .buttonStyle(AssistantActionButtonStyle(kind: .secondary))
        } else {
          AssistantLoadingState(title: "Loading connections")
            .frame(maxWidth: .infinity, minHeight: 180)
        }
      } else {
        VStack(alignment: .leading, spacing: 6) {
          Text("Explore your people").font(.title3.weight(.semibold))
          Text(
            "Choose someone to see who they’re connected to and how. Follow a person to explore further."
          )
          .font(.subheadline).foregroundStyle(.secondary)
        }
        if people.isEmpty {
          Text("No matching people. Try another name.").font(.subheadline)
        }
        AssistantGroupedSection(title: "Your people", padded: false) {
          ForEach(Array(people.enumerated()), id: \.element.id) { index, person in
            if index > 0 { AssistantDivider() }
            Button {
              query = ""
              trail = [person.id]
            } label: {
              AssistantRow(title: person.name, detail: "Explore connections", showsChevron: true)
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("assistant.people.choose.\(person.id)")
          }
        }
      }
    }
    .task(id: focusID) {
      if let id = focusID, model.personCards[id] == nil { await load(id) }
    }
    .onChange(of: focusID) { _, _ in
      failed = false
      focusChanged(focusID)
    }
    .sheet(item: $inspecting) { branch in
      NavigationStack {
        AssistantEditor {
          AssistantGroupedSection(title: "Recorded relationships", padded: false) {
          ForEach(Array(branch.group.relations.enumerated()), id: \.element.id) { index, evidence in
          if index > 0 { AssistantDivider() }
          NavigationLink {
            PersonRelationshipEvidenceScreen(evidence: evidence) {
              if let id = focusID { await model.refreshPersonEvidence(id: id) }
              inspecting = nil
            }
          } label: {
            VStack(alignment: .leading, spacing: 6) {
              Text(evidence.sentence).font(.subheadline)
              if !evidence.span.isEmpty {
                Text(evidence.span).font(.caption).foregroundStyle(.secondary)
              }
              if evidence.unreviewed {
                Label("Not yet confirmed", systemImage: "questionmark.circle")
                  .font(.caption).foregroundStyle(AssistantTheme.warning(for: colorScheme))
              }
            }.padding(.horizontal, 24).padding(.vertical, 16)
              .frame(maxWidth: .infinity, minHeight: 56, alignment: .leading)
          }
          .buttonStyle(.plain)
          }
          }
        }
        .scrollContentBackground(.hidden)
        .background(AssistantTheme.canvas(for: colorScheme))
        .navigationTitle("Relationship evidence")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
          ToolbarItem(placement: .confirmationAction) { Button { inspecting = nil } label: { Image(systemName: "checkmark") }.buttonStyle(AssistantToolbarButtonStyle()).accessibilityLabel("Done") }.sharedBackgroundVisibility(.hidden)
        }
      }
    }
  }

  private func load(_ id: String) async {
    failed = false
    await model.loadPersonCard(id: id)
    guard !Task.isCancelled, focusID == id else { return }
    failed = model.personCards[id] == nil
  }
}

/// A phone-sized branching diagram, not a force layout. Anchor preferences
/// keep wires attached as names wrap or Dynamic Type changes node heights.
struct PeopleConnectionMap: View {
  let card: PersonCard
  let open: (String) -> Void
  let inspect: (PeopleConnectionBranch) -> Void
  var pageChanged: () -> Void = {}
  @Environment(\.colorScheme) private var colorScheme
  @State private var page = 0
  private var branches: [PeopleConnectionBranch] { PeopleConnectionBranch.branches(for: card) }
  private var pageCount: Int { max(1, (branches.count + 3) / 4) }
  private var currentPage: Int { min(page, pageCount - 1) }
  private var visible: [PeopleConnectionBranch] {
    Array(branches.dropFirst(currentPage * 4).prefix(4))
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 16) {
      VStack(alignment: .leading, spacing: 6) {
        Text("Direct connections").font(.headline)
        Text(
          "Relationships are shown relative to \(card.name). Tap a person to follow their connections."
        )
        .font(.caption).foregroundStyle(.secondary)
      }
      VStack(alignment: .leading, spacing: 18) {
        HStack(spacing: 12) {
          Text(card.initials).font(.system(size: 18, weight: .semibold))
            .frame(width: 44, height: 44)
            .background(.white.opacity(0.15), in: Circle())
            .accessibilityHidden(true)
          VStack(alignment: .leading, spacing: 4) {
            Text(card.name).font(.headline)
            Text("\(branches.count) direct \(branches.count == 1 ? "connection" : "connections")")
              .font(.caption).opacity(0.8)
          }
          Spacer(minLength: 0)
        }
        .padding(16)
        .foregroundStyle(AssistantTheme.stageStrong)
        .background(AssistantTheme.accent, in: RoundedRectangle(cornerRadius: 22))
        .anchorPreference(key: PeopleNodeAnchors.self, value: .bounds) { ["focus": $0] }

        ForEach(visible) { branch in
          branchNode(branch)
            .anchorPreference(key: PeopleNodeAnchors.self, value: .bounds) { [branch.id: $0] }
        }
      }
      .padding(.leading, 28)
      .backgroundPreferenceValue(PeopleNodeAnchors.self) { anchors in
        GeometryReader { geometry in
          if let focus = anchors["focus"] {
            let root = geometry[focus]
            if let last = visible.last, let bottom = anchors[last.id] {
              Path { path in
                path.move(to: CGPoint(x: root.minX, y: root.midY))
                path.addLine(to: CGPoint(x: 6, y: root.midY))
                path.addLine(to: CGPoint(x: 6, y: geometry[bottom].midY))
              }
              .stroke(
                AssistantTheme.accent(for: colorScheme).opacity(0.3),
                style: StrokeStyle(lineWidth: 1.5, lineJoin: .round))
            }
            ForEach(visible) { branch in
              if let anchor = anchors[branch.id] {
                let node = geometry[anchor]
                Path { path in
                  path.move(to: CGPoint(x: 6, y: node.midY))
                  path.addLine(to: CGPoint(x: node.minX, y: node.midY))
                }
                .stroke(
                  tint(branch).opacity(0.55),
                  style: StrokeStyle(
                    lineWidth: 1.5, lineCap: .round, lineJoin: .round,
                    dash: branch.needsReview ? [4, 4] : []))
                Circle().fill(tint(branch))
                  .frame(width: 5, height: 5)
                  .position(x: node.minX, y: node.midY)
              }
            }
          }
        }.allowsHitTesting(false).accessibilityHidden(true)
      }
      if branches.isEmpty {
        Text(
          "No person-to-person connections recorded yet. This doesn’t mean they have no relationships."
        )
        .font(.subheadline).foregroundStyle(.secondary)
      } else {
        Text(
          "Dashed branches include evidence that hasn’t been confirmed. Lines don’t imply relationships between neighboring people."
        )
        .font(.caption).foregroundStyle(.secondary)
      }
      if pageCount > 1 {
        HStack {
          Button("Previous") { page = max(0, currentPage - 1) }.disabled(currentPage == 0)
          Spacer()
          Text("\(currentPage + 1) of \(pageCount)").font(.caption.monospacedDigit())
          Spacer()
          Button("Next") { page = min(pageCount - 1, currentPage + 1) }
            .disabled(currentPage == pageCount - 1)
        }
        .font(.subheadline)
        .buttonStyle(AssistantActionButtonStyle(kind: .secondary, compact: true))
        .frame(minHeight: 44)
      }
    }
    .onChange(of: card.id) { _, _ in page = 0 }
    .onChange(of: currentPage) { _, _ in pageChanged() }
  }

  private func tint(_ branch: PeopleConnectionBranch) -> Color {
    branch.needsReview
      ? AssistantTheme.warning(for: colorScheme) : AssistantTheme.accent(for: colorScheme)
  }

  private func branchNode(_ branch: PeopleConnectionBranch) -> some View {
    VStack(alignment: .leading, spacing: 0) {
      Button {
        if let id = branch.contactID { open(id) } else { inspect(branch) }
      } label: {
        HStack(alignment: .top, spacing: 10) {
          PersonInitialsBadge(initials: branch.group.representative.otherInitials, size: 36)
          VStack(alignment: .leading, spacing: 5) {
            Text(branch.group.representative.otherLabel).font(.subheadline.weight(.semibold))
            Text(branch.label).font(.caption.weight(.medium)).foregroundStyle(tint(branch))
            if let detail = branch.detail {
              Text(detail).font(.caption).foregroundStyle(.secondary)
            }
            if branch.needsReview {
              Text("Needs review").font(.caption2).foregroundStyle(.secondary)
            }
          }
          .fixedSize(horizontal: false, vertical: true)
          Spacer(minLength: 0)
          Image(
            systemName: branch.contactID == nil
              ? "doc.text.magnifyingglass" : "arrow.turn.down.right"
          )
          .font(.system(size: 12, weight: .medium)).foregroundStyle(tint(branch))
          .accessibilityHidden(true)
        }
        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
        .padding(14)
        .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .accessibilityHint(
        branch.contactID == nil
          ? "No linked profile. View recorded evidence." : "Make this person the center of the map"
      )
      .accessibilityIdentifier("assistant.people.node.\(branch.id)")
      Divider().padding(.horizontal, 14)
      Button {
        inspect(branch)
      } label: {
        HStack {
          Text("View evidence (\(branch.group.relations.count))")
          Spacer(minLength: 4)
          Image(systemName: "chevron.right").accessibilityHidden(true)
        }
        .font(.caption)
        .foregroundStyle(AssistantTheme.inkMuted(for: colorScheme))
        .padding(.horizontal, 14).padding(.vertical, 10).frame(minHeight: 44)
        .contentShape(Rectangle())
      }.buttonStyle(.plain)
    }
    .background(AssistantTheme.raised(for: colorScheme), in: RoundedRectangle(cornerRadius: 20))
    .overlay {
      RoundedRectangle(cornerRadius: 20).strokeBorder(tint(branch).opacity(0.22), lineWidth: 1)
    }
  }
}

private struct PeopleNodeAnchors: PreferenceKey {
  static let defaultValue: [String: Anchor<CGRect>] = [:]
  static func reduce(
    value: inout [String: Anchor<CGRect>], nextValue: () -> [String: Anchor<CGRect>]
  ) {
    value.merge(nextValue(), uniquingKeysWith: { _, new in new })
  }
}

/// Open branches in place. Ancestor references stay visible without recursing forever.
struct PersonConnectionOutline: View {
  let personId: String
  let ancestors: [String]
  @Environment(AppModel.self) private var model
  @Environment(\.colorScheme) private var colorScheme
  @State private var expanded: Set<String> = []
  @State private var inspecting: PersonRelationSummary?
  /// Names the relationship being removed. A single Bool disabled every branch's
  /// View source and Remove while any one removal was in flight.
  @State private var removingID: String?
  @State private var failure: String?

  private func refreshBranch() async {
    await model.refreshPersonEvidence(id: personId)
    for id in ancestors where id != personId { await model.loadPersonCard(id: id) }
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      if let card = model.personCards[personId] {
        if ancestors.count == 1 {
          Text(card.name).font(.title3.weight(.semibold))
          Text("Open a branch to see how people connect. Repeated people link back to their profile.")
            .font(.caption).foregroundStyle(.secondary)
        }
        let branches = PeopleConnectionBranch.branches(for: card)
        if branches.isEmpty { Text("No further connections recorded.").font(.caption).foregroundStyle(.secondary) }
        ForEach(branches) { branch in
          VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .top, spacing: 6) {
              if let id = branch.contactID, !ancestors.contains(id), ancestors.count < 5 {
                Button {
                  withTransaction(TranscriptDisclosure.transaction()) {
                    if expanded.contains(branch.id) { expanded.remove(branch.id) } else { expanded.insert(branch.id) }
                  }
                } label: {
                  Image(systemName: "chevron.right")
                    .rotationEffect(.degrees(expanded.contains(branch.id) ? 90 : 0))
                    .frame(width: 44, height: 44)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("\(expanded.contains(branch.id) ? "Collapse" : "Expand") \(branch.group.representative.otherLabel)")
                .accessibilityValue(expanded.contains(branch.id) ? "Expanded" : "Collapsed")
              } else {
                Image(systemName: "arrow.turn.down.right")
                  .foregroundStyle(.secondary).frame(width: 36, height: 44).accessibilityHidden(true)
              }
              VStack(alignment: .leading, spacing: 4) {
                if let id = branch.contactID {
                  NavigationLink { PersonCardScreen(personId: id) } label: {
                    Text(branch.group.representative.otherLabel).font(.subheadline.weight(.semibold))
                  }
                } else {
                  Text(branch.group.representative.otherLabel).font(.subheadline.weight(.semibold))
                }
                Text(branch.label).font(.caption).foregroundStyle(.secondary)
                if let detail = branch.detail { Text(detail).font(.caption).foregroundStyle(.secondary) }
                if branch.needsReview { Text("Needs review").font(.caption2).foregroundStyle(.secondary) }
                if ancestors.count >= 5, let id = branch.contactID, !ancestors.contains(id) {
                  Text("Open this profile to continue exploring").font(.caption2).foregroundStyle(.secondary)
                }
                if let id = branch.contactID, ancestors.contains(id) {
                  Text("Already on this branch").font(.caption2).foregroundStyle(.secondary)
                }
                DisclosureGroup("Manage connection (\(branch.group.relations.count))") {
                  ForEach(branch.group.relations) { evidence in
                    VStack(alignment: .leading, spacing: 4) {
                      Text(evidence.sentence).font(.caption)
                      AssistantFlowLayout(spacing: 8) {
                        Button("View source") { inspecting = evidence }
                          .buttonStyle(AssistantActionButtonStyle(kind: .secondary))
                        AssistantConfirmationButton("Remove", hint: "The source note and other claims stay saved.") {
                          removingID = evidence.id
                          failure = nil
                          if await model.removeKnowledgeRelation(id: evidence.id) { await refreshBranch() }
                          else { failure = "Couldn’t remove this connection. Try again." }
                          removingID = nil
                        }
                      }.font(.caption).frame(minHeight: 44).disabled(removingID == evidence.id)
                    }
                  }
                }.font(.caption).padding(.top, 4)
              }.frame(maxWidth: .infinity, alignment: .leading)
            }
            if expanded.contains(branch.id), let id = branch.contactID, !ancestors.contains(id), ancestors.count < 5 {
              PersonConnectionOutline(personId: id, ancestors: ancestors + [id])
                .padding(.leading, 12)
                .overlay(alignment: .leading) { Rectangle().fill(AssistantTheme.inkMuted(for: colorScheme).opacity(0.25)).frame(width: 1) }
            }
          }.padding(.vertical, 6)
          Divider()
        }
      } else {
        AssistantLoadingState(title: "Loading connections")
        Button("Try again") { Task { await model.loadPersonCard(id: personId) } }
      }
      if let failure { Text(failure).font(.caption).foregroundStyle(.red) }
    }
    .tint(AssistantTheme.accent(for: colorScheme))
    .task(id: personId) { if model.personCards[personId] == nil { await model.loadPersonCard(id: personId) } }
    .sheet(item: $inspecting) { evidence in
      NavigationStack {
        PersonRelationshipEvidenceScreen(evidence: evidence) { await refreshBranch() }
      }
    }

  }
}
