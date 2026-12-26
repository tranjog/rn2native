import Foundation

/// Sends actions to a feature model with no UI, for `rn2native feature drive`.
///
/// `RN2NATIVE_DRIVE_ACTIONS` is a JSON array of actions in Swift's enum coding (`{"onAppear": {}}`,
/// `{"select": {"id": 3}}`). The state after each action is written to `RN2NATIVE_DRIVE_OUT` as
/// `{"states": [...]}`. Without both variables it does nothing, so the test passes in normal runs.
@MainActor
public enum Drive {
    @discardableResult
    public static func run<Action: Decodable, State: Encodable>(
        environment: [String: String] = ProcessInfo.processInfo.environment,
        send: (Action) async -> Void,
        state: () -> State
    ) async throws -> Int {
        guard let json = environment["RN2NATIVE_DRIVE_ACTIONS"], let out = environment["RN2NATIVE_DRIVE_OUT"] else {
            return 0
        }
        let actions = try JSONDecoder().decode([Action].self, from: Data(json.utf8))
        var states: [String] = []
        for action in actions {
            await send(action)
            states.append(String(decoding: try JSONEncoder().encode(state()), as: UTF8.self))
        }
        try Data("{\"states\":[\(states.joined(separator: ","))]}".utf8).write(to: URL(fileURLWithPath: out))
        return actions.count
    }
}
