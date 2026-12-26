import Core
import Foundation
import Observation

/// `__feature__` in docs/parity-manifest.yaml.
/// The surface is IOS-ARCH-002: `send(_:)` and a read-only `state`,
/// with the same `Action` cases and `State` fields as `__Name__ViewModel` on Android.
@MainActor
@Observable
public final class __Name__Model {
    /// Codable, so `rn2native feature drive` can send actions as JSON: `{"onAppear": {}}` (IOS-ARCH-003).
    public enum Action: Codable, Equatable, Sendable {
        case onAppear
    }

    /// A value: Codable, so `rn2native feature drive` and `rn2native feature render` can read and write it (IOS-ARCH-003).
    public struct State: Codable, Equatable, Sendable {
        public var appeared: Bool

        public init(appeared: Bool = false) {
            self.appeared = appeared
        }
    }

    /// Everything from outside the feature: clock, network, storage, SDKs (IOS-ARCH-004).
    public struct Dependencies: Sendable {
        public var clock: __Prefix__Clock

        public init(clock: __Prefix__Clock) {
            self.clock = clock
        }

        /// The app's services, for the app shell (`__Name__View(environment:)`).
        @MainActor public init(environment: AppEnvironment) {
            self.init(clock: environment.clock)
        }
    }

    public private(set) var state: State
    @ObservationIgnored private let dependencies: Dependencies

    public init(state: State = State(), dependencies: Dependencies) {
        self.state = state
        self.dependencies = dependencies
    }

    /// Handles one action. Await the returned task to wait for its effects (tests, `rn2native feature drive`).
    @discardableResult
    public func send(_ action: Action) -> Task<Void, Never> {
        switch action {
        case .onAppear:
            // RN's mount effect runs once per screen; SwiftUI calls onAppear each time the screen
            // shows again (IOS-ARCH-010).
            guard !state.appeared else { return Task {} }
            state.appeared = true
            return Task {}
        }
    }
}
