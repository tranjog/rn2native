import Foundation

/// What the app reports to the parity probe, which debug builds write for `rn2native parity`
/// (rn2native's docs/parity-probe.md). Report what users see and what the app decides on, under
/// the names the project's `rn-state` and `rn-persisted` hooks give the RN app's state. Release
/// builds have no probe: the values are kept and never read.
@MainActor
public final class ParityReport {
    /// State values by name, as JSON: `state.json` beside the route.
    public private(set) var state: [String: Data] = [:]
    /// Stored values by name, as JSON: `persisted.json`, what a journey stored.
    public private(set) var stored: [String: Data] = [:]
    /// Called after a value changes: the probe rewrites its records.
    public var onChange: (() -> Void)?

    public init() {}

    /// Sets the state value `name`.
    public func report(_ name: String, _ value: some Encodable) {
        guard let data = Self.encode(value), state[name] != data else { return }
        state[name] = data
        onChange?()
    }

    /// Sets the stored value `name`.
    public func store(_ name: String, _ value: some Encodable) {
        guard let data = Self.encode(value), stored[name] != data else { return }
        stored[name] = data
        onChange?()
    }

    private static func encode(_ value: some Encodable) -> Data? {
        let encoder = JSONEncoder()
        encoder.outputFormatting = .sortedKeys
        return try? encoder.encode(value)
    }
}

/// How the probe answers a request a flow mocks (`# hold:`, `# empty:`, `# fail:`).
public enum NetworkMock: String, Sendable {
    /// Recorded, never answered: a loading state stays on screen.
    case hold
    /// Sent, with the response's top-level lists emptied.
    case empty
    /// Never sent, answered with an error.
    case fail
}

/// The network client's side of the probe: it names each request (a GraphQL operation, or an
/// endpoint from `shared/api/endpoints.json`), asks for a mock, and records the request.
@MainActor
public protocol NetworkObserver: AnyObject {
    /// The mock for the request named `name`, or nil to send it.
    func mock(for name: String) -> NetworkMock?
    /// Records one request as a line of the trace: `{"kind": "http", "method", "url", "body",
    /// "status"}` or `{"operationName", "operationType", "variables", "errors"}`. The probe adds the
    /// route and redacts secrets.
    func record(_ line: [String: any Sendable])
}
