#if DEBUG
    import Core
    import Foundation

    /// The parity probe (debug builds only), for `rn2native parity` (rn2native's
    /// docs/parity-probe.md). Its records are files in `Documents/rn2native-probe`:
    ///
    /// - `state.json`: `{"schema": "rn2native-parity-state/1", "route": …}` and the app's
    ///   `ParityReport` state values, rewritten on every change of screen, request and report.
    /// - `persisted.json`: `{"schema": "rn2native-parity-persisted/1"}` and the report's stored values.
    /// - `network-trace.jsonl`: one line per request, the last 1000.
    ///
    /// It applies what the runner seeded there before a flow: `config.clock` (the app's clock starts
    /// at that time and runs on) and `config.mocks` (`hold`, `empty` and `fail`, by request name).
    /// With neither, it changes nothing the app does.
    @MainActor
    public final class ParityProbe: NetworkObserver {
        enum Key {
            static let state = "state.json"
            static let persisted = "persisted.json"
            static let trace = "network-trace.jsonl"
            static let clock = "config.clock"
            static let mocks = "config.mocks"
        }
        static let maxTraceLines = 1000
        /// Keys whose values never reach a record.
        nonisolated static let secret = "pass(word)?|token|jwt|secret|authorization|cookie"

        /// The app's clock: the seeded start time running on, or the system clock.
        public let clock: __Prefix__Clock
        /// The runner seeded the app since its last launch: seeding clears the records, so there's
        /// no `state.json` yet.
        public let seeded: Bool

        private let directory: URL
        private let report: ParityReport
        private let mocks: [String: NetworkMock]
        private var route: String?
        private var trace: [String] = []

        /// Reads the seeded clock and mocks from `directory` (default: `Documents/rn2native-probe`).
        /// Throws on malformed mocks: a seeding bug, which the app shouldn't run past.
        public init(
            report: ParityReport, directory: URL? = nil, now: @escaping @Sendable () -> Date = { Date() }
        ) throws {
            self.report = report
            self.directory =
                directory
                ?? FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
                .appendingPathComponent("rn2native-probe")
            try? FileManager.default.createDirectory(at: self.directory, withIntermediateDirectories: true)
            let read = { [directory = self.directory] (key: String) in
                try? String(contentsOf: directory.appendingPathComponent(key), encoding: .utf8)
            }
            seeded = read(Key.state) == nil
            mocks = try Self.parseMocks(read(Key.mocks))
            if let start = read(Key.clock).flatMap(Self.parseDate) {
                let offset = start.timeIntervalSince(now())
                clock = __Prefix__Clock { now().addingTimeInterval(offset) }
            } else {
                clock = __Prefix__Clock(now: now)
            }
            report.onChange = { [weak self] in self?.write() }
        }

        /// The focused screen changed.
        public func navigated(to route: String) {
            self.route = route
            write()
        }

        public func mock(for name: String) -> NetworkMock? { mocks[name] }

        public func record(_ line: [String: any Sendable]) {
            var line = line
            line["route"] = route
            guard JSONSerialization.isValidJSONObject(Self.redact(line)),
                let data = try? JSONSerialization.data(withJSONObject: Self.redact(line), options: .sortedKeys),
                let text = String(data: data, encoding: .utf8)
            else { return }
            trace = Array((trace + [text]).suffix(Self.maxTraceLines))
            save(trace.joined(separator: "\n") + "\n", Key.trace)
            write()
        }

        /// Rewrites `state.json` and `persisted.json` now.
        public func write() {
            save(Self.document(schema: "rn2native-parity-state/1", route: route, values: report.state), Key.state)
            save(
                Self.document(schema: "rn2native-parity-persisted/1", route: nil, values: report.stored), Key.persisted)
        }

        private func save(_ text: String?, _ key: String) {
            guard let text else { return }
            try? text.write(to: directory.appendingPathComponent(key), atomically: true, encoding: .utf8)
        }

        /// `{"schema", "route"?, name: value…}`, keys sorted.
        nonisolated static func document(schema: String, route: String?, values: [String: Data]) -> String? {
            var object: [String: Any] = ["schema": schema]
            if schema.hasSuffix("state/1") { object["route"] = route ?? NSNull() }
            for (name, data) in values {
                object[name] = try? JSONSerialization.jsonObject(with: data, options: .fragmentsAllowed)
            }
            guard let data = try? JSONSerialization.data(withJSONObject: object, options: .sortedKeys) else {
                return nil
            }
            return String(data: data, encoding: .utf8)
        }

        nonisolated static func redact(_ value: Any) -> Any {
            if let object = value as? [String: Any] {
                return object.reduce(into: [String: Any]()) { result, entry in
                    result[entry.key] =
                        entry.key.range(of: secret, options: [.regularExpression, .caseInsensitive]) != nil
                        ? "<redacted>" : redact(entry.value)
                }
            }
            if let list = value as? [Any] { return list.map(redact) }
            return value
        }

        /// `{"hold": [names], "empty": [names], "fail": [names], …}`; other fields are the app's own.
        nonisolated static func parseMocks(_ text: String?) throws -> [String: NetworkMock] {
            guard let text, !text.isEmpty else { return [:] }
            guard let object = try JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any] else {
                throw ProbeError.malformedMocks(text)
            }
            var mocks: [String: NetworkMock] = [:]
            for kind in [NetworkMock.hold, .empty, .fail] {
                guard let names = object[kind.rawValue] else { continue }
                guard let names = names as? [String] else { throw ProbeError.malformedMocks(text) }
                for name in names { mocks[name] = kind }
            }
            return mocks
        }

        nonisolated static func parseDate(_ text: String) -> Date? {
            let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
            let formatter = ISO8601DateFormatter()
            if let date = formatter.date(from: trimmed) { return date }
            formatter.formatOptions.insert(.withFractionalSeconds)
            return formatter.date(from: trimmed)
        }
    }

    public enum ProbeError: Error {
        case malformedMocks(String)
    }
#endif
