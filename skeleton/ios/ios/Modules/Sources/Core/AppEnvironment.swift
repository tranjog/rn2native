/// What the app gives every feature: the services a feature's `Dependencies` are built from.
/// The app shell creates one and passes it to each feature's view (`<Name>View(environment:)`);
/// tests build `Dependencies` directly instead. Add a service here when a feature first needs one,
/// as a protocol with the app's implementation behind it.
@MainActor
public struct AppEnvironment {
    public var clock: __Prefix__Clock
    /// Moves between screens: the app shell's navigation stack.
    public var navigator: any AppNavigator
    /// The RN route the feature's screen was opened with: the shell sets it for each screen it draws.
    public var route: String
    /// What the app reports to the parity probe: state and stored values (`ParityReport`).
    public var parity: ParityReport
    /// The probe's view of the network, for the API client: mocks and the request trace. Nil in
    /// release builds.
    public var network: (any NetworkObserver)?

    public init(
        clock: __Prefix__Clock = .system, navigator: any AppNavigator = NoNavigator(), route: String = "",
        parity: ParityReport = ParityReport(), network: (any NetworkObserver)? = nil
    ) {
        self.clock = clock
        self.navigator = navigator
        self.route = route
        self.parity = parity
        self.network = network
    }

    /// This environment for a screen opened at `route`.
    public func at(_ route: String) -> AppEnvironment {
        var environment = self
        environment.route = route
        return environment
    }
}

/// Navigation between RN routes, by name, as the RN app's navigator moves.
@MainActor
public protocol AppNavigator {
    func push(_ route: String)
    func pop()
    /// Replaces the whole stack with `route`, as a reset does (signing in or out).
    func reset(to route: String)
}

/// A navigator that goes nowhere: previews and tests.
public struct NoNavigator: AppNavigator {
    public init() {}
    public func push(_ route: String) {}
    public func pop() {}
    public func reset(to route: String) {}
}
