#if DEBUG
import CryptoKit
import Foundation
#endif

enum DerivedHealthKind: String, CaseIterable, Codable, Identifiable {
    case sleepWake, steps, workouts
    var id: Self { self }
}

#if DEBUG
/// The local upload pause is tied to the same publisher and authority as the
/// canonical consent. Persist only an operation ID, never a summary or a credential.
struct DerivedHealthWithdrawals {
    struct Scope: Equatable {
        let owner: String
        let publisher: String
        let authority: String

        static func signedIn(owner: String?, pairedToken: String, readbackOwner: String, authority: String) -> Self? {
            let prefix = "asd1_"
            guard owner == readbackOwner, pairedToken.hasPrefix(prefix),
                  let publisher = pairedToken.dropFirst(prefix.count)
                    .split(separator: "_", maxSplits: 1, omittingEmptySubsequences: false).first,
                  !publisher.isEmpty else { return nil }
            return Self(owner: readbackOwner, publisher: String(publisher), authority: authority)
        }

        fileprivate func partition(for kind: DerivedHealthKind) -> String {
            // Canonical authority includes the workspace and activation. A URL alias
            // for that same server must not bypass a pause.
            let components = [owner, publisher, authority, kind.rawValue]
            let framed = components.map { "\($0.utf8.count):\($0)" }.joined()
            return SHA256.hash(data: Data(framed.utf8)).map { String(format: "%02x", $0) }.joined()
        }
    }

    var directory = URL.applicationSupportDirectory.appending(path: "DerivedHealthWithdrawals", directoryHint: .isDirectory)

    func pending(_ kind: DerivedHealthKind, in scope: Scope) throws -> UUID? {
        let data: Data
        do {
            data = try Data(contentsOf: file(kind, in: scope))
        } catch let error as CocoaError where error.code == .fileReadNoSuchFile || error.code == .fileNoSuchFile {
            return nil
        }
        guard let value = String(data: data, encoding: .utf8), let operation = UUID(uuidString: value) else {
            throw CocoaError(.fileReadCorruptFile)
        }
        return operation
    }

    func begin(_ kind: DerivedHealthKind, in scope: Scope, operation: UUID) throws -> UUID {
        if let existing = try pending(kind, in: scope) { return existing }
        var directory = directory
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try directory.setResourceValues(values)
        let data = Data(operation.uuidString.utf8)
        #if os(iOS)
        try data.write(to: file(kind, in: scope), options: [.atomic, .completeFileProtection])
        #else
        try data.write(to: file(kind, in: scope), options: .atomic)
        #endif
        return operation
    }

    /// An unsuccessful request or an unrelated readback must leave the pause in place.
    func reconcile(_ kind: DerivedHealthKind, in scope: Scope, enabled: Bool, operationId: String?) throws -> Bool {
        guard let pending = try pending(kind, in: scope) else { return false }
        guard !enabled, operationId.flatMap(UUID.init(uuidString:)) == pending else { return true }
        try FileManager.default.removeItem(at: file(kind, in: scope))
        return false
    }

    private func file(_ kind: DerivedHealthKind, in scope: Scope) -> URL {
        directory.appending(path: scope.partition(for: kind), directoryHint: .notDirectory)
    }
}
#endif
