import MapKit
import SwiftUI

enum AddressMapMatch {
    static func accepts(query: String, name: String, address: String) -> Bool {
        func words(_ value: String) -> Set<String> {
            let folded = value.folding(options: [.caseInsensitive, .diacriticInsensitive], locale: Locale(identifier: "en_US_POSIX"))
                .replacingOccurrences(of: #"\bunited states(?: of america)?\b|\busa\b|\bu\.s\.a\.?"#, with: "us", options: .regularExpression)
            let aliases = ["avenue": "ave", "street": "st", "road": "rd", "boulevard": "blvd",
                           "drive": "dr", "lane": "ln", "court": "ct", "place": "pl", "highway": "hwy"]
            return Set(folded.components(separatedBy: CharacterSet.alphanumerics.inverted)
                .filter { !$0.isEmpty }.map { aliases[$0] ?? $0 })
        }
        // Calendar locations often prepend a venue and descriptive prose. Apple
        // geocodes the street address, which need not repeat those venue words.
        if let street = query.range(of: #"\b[0-9]+[A-Za-z]?\s+\p{L}"#, options: .regularExpression) {
            let requested = words(String(query[street.lowerBound...]))
            return requested.count >= 3 && requested.isSubset(of: words(address))
        }
        // A bare venue name has no locality and can match another city's place.
        let requested = words(query)
        return query.contains(",") && requested.count >= 3
            && requested.isSubset(of: words(name + " " + address))
    }
}

/// Bounded, in-memory lookup reuse; a map result is never calendar identity evidence.
@MainActor
private final class AddressMapLookup {
    static let shared = AddressMapLookup()
    private var cache: [String: MKMapItem] = [:]
    private var order: [String] = []
    private var requests: [String: Task<MKMapItem?, Never>] = [:]

    func item(for address: String) async -> MKMapItem? {
        if let item = cache[address] { return item }
        if let request = requests[address] { return await request.value }
        let task = Task { @MainActor () -> MKMapItem? in
            guard let request = MKGeocodingRequest(addressString: address) else { return nil }
            let timeout = Task { @MainActor in
                do { try await Task.sleep(for: .seconds(8)); request.cancel() } catch { }
            }
            defer { timeout.cancel() }
            guard let items = try? await request.mapItems else { return nil }
            let matches = items.filter {
                AddressMapMatch.accepts(query: address, name: $0.name ?? "", address: $0.address?.fullAddress ?? "")
            }
            // Never select an arbitrary first pin for an ambiguous or unmatched address.
            return matches.count == 1 ? matches.first : nil
        }
        requests[address] = task
        let result = await task.value
        requests[address] = nil
        if let result {
            cache[address] = result
            order.append(address)
            if order.count > 32 { cache.removeValue(forKey: order.removeFirst()) }
        }
        return result
    }
}

/// Map / Preview 62:20401: one native preview per dialog, 172pt high, 12pt corners.
/// Multiple addresses share a chooser instead of repeating the map for every row.
struct AssistantInlineAddressMap: View {
    let locations: [String]
    @State private var selection: String?
    @State private var item: MKMapItem?
    @State private var loading = false
    @State private var visible = false
    @State private var resolvedAddress: String?
    @State private var retryRevision = 0
    @Environment(\.colorScheme) private var colorScheme

    private var addresses: [String] {
        locations.reduce(into: [String]()) { result, location in
            let value = location.trimmingCharacters(in: .whitespacesAndNewlines)
            let scheme = URLComponents(string: value)?.scheme?.lowercased()
            if !value.isEmpty && scheme != "https" && scheme != "http" && !result.contains(value) { result.append(value) }
        }
    }
    private var address: String? {
        if let selection, addresses.contains(selection) { return selection }
        return addresses.first
    }

    var body: some View {
        if let address {
            VStack(alignment: .leading, spacing: 8) {
                if addresses.count > 1 {
                    Menu {
                        ForEach(addresses, id: \.self) { value in
                            Button(value) { selection = value }
                        }
                    } label: {
                        HStack(spacing: 8) {
                            Text("Map preview").assistantTextStyle(.supporting).fontWeight(.semibold)
                            Spacer(minLength: 8)
                            Text("Change location").assistantTextStyle(.supporting)
                            Image(systemName: "chevron.up.chevron.down").font(.system(size: 12))
                        }
                        .frame(maxWidth: .infinity, minHeight: 44)
                        .contentShape(Rectangle())
                    }
                    .foregroundStyle(AssistantTheme.accent(for: colorScheme))
                    Text(address).assistantTextStyle(.supporting)
                        .foregroundStyle(AssistantTheme.inkMuted(for: colorScheme))
                        .fixedSize(horizontal: false, vertical: true)
                }
                if let url = GeneratedCardValue.mapsURL(address) {
                    Link(destination: url) {
                        Group {
                            if let item, resolvedAddress == address {
                                Map(initialPosition: .region(MKCoordinateRegion(
                                    center: item.location.coordinate,
                                    span: MKCoordinateSpan(latitudeDelta: 0.008, longitudeDelta: 0.008))), interactionModes: []) {
                                    Marker(item: item).tint(AssistantTheme.accent(for: colorScheme))
                                }
                                .id(address)
                                .mapStyle(.standard(elevation: .flat))
                                .allowsHitTesting(false)
                                .accessibilityHidden(true)
                            } else {
                                VStack(spacing: 8) {
                                    if loading { AssistantSpinner(color: AssistantTheme.accent(for: colorScheme)) }
                                    Image(systemName: "map").font(.system(size: 24))
                                        .opacity(loading ? 0 : 1)
                                    Text(loading ? "Loading map…" : "Open address in Apple Maps")
                                        .assistantTextStyle(.supporting)
                                }
                                .foregroundStyle(AssistantTheme.accent(for: colorScheme))
                                .frame(maxWidth: .infinity, maxHeight: .infinity)
                                .background(AssistantTheme.sunken(for: colorScheme))
                            }
                        }
                        .frame(height: 172)
                        .clipShape(RoundedRectangle(cornerRadius: 12))
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Open map in Apple Maps")
                    .accessibilityValue(address)
                    if !loading, resolvedAddress == address, item == nil {
                        Button("Retry map", systemImage: "arrow.clockwise") {
                            resolvedAddress = nil
                            retryRevision += 1
                        }
                        .buttonStyle(AssistantActionButtonStyle(kind: .secondary))
                    }
                }
            }
            .onScrollVisibilityChange(threshold: 0.1) { visible = $0 }
            .task(id: visible ? "\(address):\(retryRevision)" : nil) {
                guard visible, resolvedAddress != address else { return }
                loading = true
                let result = await AddressMapLookup.shared.item(for: address)
                guard !Task.isCancelled else { return }
                item = result
                resolvedAddress = address
                loading = false
            }
        }
    }
}

/// A route from the maps tool: both ends, the line to draw, time, distance,
/// and the Apple Maps link. Parsed from the `route` card payload.
struct RouteInfo: Hashable {
    struct Place: Hashable {
        let label: String
        let address: String
        let latitude: Double
        let longitude: Double
        let current: Bool
        var coordinate: CLLocationCoordinate2D { .init(latitude: latitude, longitude: longitude) }
    }

    let id: String
    let mode: String
    let origin: Place
    let destination: Place
    let durationSeconds: Double
    let distanceMeters: Double
    let departAt: Date?
    let arriveAt: Date?
    private let hasTiming: Bool
    let routeName: String
    let hasTolls: Bool
    let steps: [String]
    let line: [Place]
    let mapsURL: URL?

    init?(data: [String: JSONValue]) {
        func number(_ value: JSONValue?) -> Double? {
            if case let .number(number)? = value, number.isFinite { return number }
            return nil
        }
        func place(_ value: JSONValue?) -> Place? {
            guard case let .object(raw)? = value, let lat = number(raw["lat"]), let lng = number(raw["lng"]),
                  let label = raw["label"]?.string, !label.isEmpty else { return nil }
            return Place(label: label, address: raw["address"]?.string ?? "", latitude: lat, longitude: lng,
                         current: raw["current"] == .bool(true))
        }
        guard let id = data["id"]?.string,
              let origin = place(data["origin"]), let destination = place(data["destination"]),
              let duration = number(data["durationSeconds"]), let distance = number(data["distanceMeters"]) else {
            return nil
        }
        self.id = id
        self.mode = data["mode"]?.string ?? "driving"
        self.origin = origin
        self.destination = destination
        self.durationSeconds = duration
        self.distanceMeters = distance
        let departure = data["departAt"]?.string ?? ""
        let arrival = data["arriveAt"]?.string ?? ""
        self.departAt = ISO8601DateFormatter.flexible(departure)
        self.arriveAt = ISO8601DateFormatter.flexible(arrival)
        self.hasTiming = !departure.isEmpty || !arrival.isEmpty
        self.routeName = data["routeName"]?.string ?? ""
        self.hasTolls = data["hasTolls"] == .bool(true)
        self.steps = {
            guard case let .array(values)? = data["steps"] else { return [] }
            return values.compactMap { value in
                guard case let .object(step) = value else { return nil }
                return step["instruction"]?.string
            }
        }()
        let decoded = Self.decodePolyline(data["polyline"]?.string ?? "")
        self.line = decoded.count >= 2
            ? decoded.map { Place(label: "", address: "", latitude: $0.0, longitude: $0.1, current: false) }
            : [origin, destination]
        let link = data["mapsUrl"]?.string ?? ""
        self.mapsURL = link.hasPrefix("https://maps.apple.com/") ? URL(string: link) : nil
    }

    func timeLabel(ownerTimeZoneID: String?, locale: Locale = .autoupdatingCurrent) -> String? {
        guard hasTiming else { return nil }
        guard let departAt, let arriveAt,
              let ownerTimeZoneID, let timeZone = TimeZone(identifier: ownerTimeZoneID) else {
            return "Time unavailable"
        }

        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = timeZone
        var style = Date.FormatStyle(locale: locale, timeZone: timeZone).hour().minute()
        if !calendar.isDate(departAt, inSameDayAs: arriveAt) {
            style = style.weekday(.abbreviated).month(.abbreviated).day().year()
        }
        // The two wall clocks may run backward during a fall-back transition.
        if timeZone.secondsFromGMT(for: departAt) != timeZone.secondsFromGMT(for: arriveAt) ||
            GeneratedCardValue.isRepeatedClock(departAt, in: timeZone) ||
            GeneratedCardValue.isRepeatedClock(arriveAt, in: timeZone) {
            style = style.timeZone(.specificName(.short))
        }
        return "leave \(departAt.formatted(style)), arrive \(arriveAt.formatted(style))"
    }

    /// Google's encoded polyline, 5-digit precision (the server's format).
    static func decodePolyline(_ encoded: String) -> [(Double, Double)] {
        let bytes = Array(encoded.utf8)
        var index = 0
        var lat = 0
        var lng = 0
        var points: [(Double, Double)] = []
        func next() -> Int? {
            var result = 0
            var shift = 0
            while index < bytes.count {
                let byte = Int(bytes[index]) - 63
                index += 1
                result |= (byte & 0x1f) << shift
                shift += 5
                if byte < 0x20 { return (result & 1) != 0 ? ~(result >> 1) : result >> 1 }
            }
            return nil
        }
        while index < bytes.count, let dLat = next(), let dLng = next() {
            lat += dLat
            lng += dLng
            points.append((Double(lat) / 1e5, Double(lng) / 1e5))
        }
        return points
    }

    /// The map region that fits the whole route with a margin.
    var region: MKCoordinateRegion {
        let lats = line.map(\.latitude)
        let lngs = line.map(\.longitude)
        let minLat = lats.min() ?? origin.latitude, maxLat = lats.max() ?? origin.latitude
        let minLng = lngs.min() ?? origin.longitude, maxLng = lngs.max() ?? origin.longitude
        return MKCoordinateRegion(
            center: .init(latitude: (minLat + maxLat) / 2, longitude: (minLng + maxLng) / 2),
            span: .init(latitudeDelta: max((maxLat - minLat) * 1.5, 0.01),
                        longitudeDelta: max((maxLng - minLng) * 1.5, 0.01))
        )
    }
}

/// The route on a native Apple map, with how long, how far, and when to
/// leave; tapping the map or the button opens the trip in Apple Maps.
struct RouteCardView: View {
    let route: RouteInfo

    @Environment(AppModel.self) private var model: AppModel?
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.openURL) private var openURL

    var body: some View {
        VStack(alignment: .leading, spacing: 24) {
            HStack(alignment: .top, spacing: 8) {
                Text("To \(route.destination.label)").assistantTextStyle(.title)
                    .frame(maxWidth: .infinity, alignment: .leading)
                Image(systemName: route.mode == "walking" ? "figure.walk" : route.mode == "cycling" ? "bicycle" : "car")
                    .font(.system(size: 20))
                    .foregroundStyle(AssistantTheme.accent(for: colorScheme))
                    .frame(width: 24, height: 24).accessibilityHidden(true)
            }
            .padding(24)
            .overlay(alignment: .bottom) { AssistantDivider(strong: true) }
            .padding([.horizontal, .top], -24)

            Text("\(Self.duration(route.durationSeconds)) · \(Self.distance(route.distanceMeters))")
                .assistantTextStyle(.heading)
                .monospacedDigit()
            if let url = route.mapsURL {
                Button { openURL(url) } label: { routeMap }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Open route to \(route.destination.label) in Apple Maps")
            } else {
                routeMap.accessibilityLabel("Map of the route to \(route.destination.label)")
            }

            VStack(alignment: .leading, spacing: 3) {
                Text("\(route.origin.current ? "Your location" : route.origin.label) → \(route.destination.label)")
                    .assistantTextStyle(.body)
                    .foregroundStyle(AssistantTheme.ink(for: colorScheme))
                if !route.destination.address.isEmpty {
                    Text(route.destination.address)
                        .font(.caption)
                        .foregroundStyle(AssistantTheme.inkMuted(for: colorScheme))
                        .lineLimit(2)
                }
                if !route.routeName.isEmpty {
                    Text("Via \(route.routeName)").assistantTextStyle(.supporting)
                        .foregroundStyle(AssistantTheme.inkMuted(for: colorScheme))
                }
                Text(summaryLine)
                    .assistantTextStyle(.supporting)
                    .foregroundStyle(AssistantTheme.inkMuted(for: colorScheme))
                    .fixedSize(horizontal: false, vertical: true)
            }

            if !route.steps.isEmpty {
                DisclosureGroup("\(route.steps.count) step\(route.steps.count == 1 ? "" : "s")") {
                    VStack(alignment: .leading, spacing: 6) {
                        ForEach(Array(route.steps.enumerated()), id: \.offset) { index, step in
                            Text("\(index + 1). \(step)")
                                .font(.subheadline)
                                .foregroundStyle(AssistantTheme.ink(for: colorScheme))
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                    .padding(.top, 6)
                }
                .font(.caption.weight(.medium))
                .tint(AssistantTheme.inkMuted(for: colorScheme))
            }

            if let url = route.mapsURL {
                Link("Open in Apple Maps", destination: url)
                    .buttonStyle(AssistantActionButtonStyle(kind: .primary, fillsWidth: true))
                    .padding(.top, 24)
                    .overlay(alignment: .top) { AssistantDivider().padding(.horizontal, -24) }
            }
        }
    }

    private var routeMap: some View {
        Map(initialPosition: .region(route.region), interactionModes: []) {
            MapPolyline(coordinates: route.line.map(\.coordinate))
                .stroke(AssistantTheme.accent(for: colorScheme), style: StrokeStyle(lineWidth: 5, lineCap: .round, lineJoin: .round))
            Marker(route.origin.current ? "You" : route.origin.label, systemImage: "location.fill",
                   coordinate: route.origin.coordinate)
                .tint(AssistantTheme.accent(for: colorScheme))
            Marker(route.destination.label, coordinate: route.destination.coordinate)
                .tint(.orange)
        }
        .mapStyle(.standard(pointsOfInterest: .excludingAll))
        .frame(height: 172)
        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
        .contentShape(Rectangle())
    }

    private var summaryLine: String {
        let mode = ["driving": "By car", "walking": "On foot", "cycling": "By bike"][route.mode] ?? "By car"
        let from = route.origin.current ? "from where you are" : "from \(route.origin.label)"
        var parts = ["\(mode) \(from)"]
        if let timing = route.timeLabel(ownerTimeZoneID: model?.bootstrap?.conversation.agentTimezone) {
            parts.append(timing)
        }
        if route.hasTolls { parts.append("tolls") }
        return parts.joined(separator: " · ")
    }

    static func duration(_ seconds: Double) -> String {
        let minutes = max(1, Int((seconds / 60).rounded()))
        if minutes < 60 { return "\(minutes) min" }
        let rest = minutes % 60
        return rest == 0 ? "\(minutes / 60) hr" : "\(minutes / 60) hr \(rest) min"
    }

    /// Miles or kilometers by the device's measurement system.
    static func distance(_ meters: Double, locale: Locale = .autoupdatingCurrent) -> String {
        let measurement = Measurement(value: meters, unit: UnitLength.meters)
        let unit: UnitLength = locale.measurementSystem == .us
            ? (meters < 320 ? .feet : .miles)
            : (meters < 1000 ? .meters : .kilometers)
        let converted = measurement.converted(to: unit)
        return converted.formatted(.measurement(width: .abbreviated, usage: .asProvided,
                                                numberFormatStyle: .number.precision(.fractionLength(unit == .miles || unit == .kilometers ? 1 : 0))
                                                    .rounded(rule: .toNearestOrAwayFromZero))
                                    .locale(locale))
    }
}
