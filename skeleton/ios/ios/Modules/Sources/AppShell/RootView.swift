import Core
import SwiftUI

#if DEBUG
    import Probe
#endif

/// The app: a navigation stack of RN routes, each drawn by the feature FeatureRegistry names. It opens on
/// `launchRoute`, the screen the RN app shows a new install.
public struct RootView: View {
    public static let launchRoute = "__launch_route__"

    @State private var navigation: StackNavigator
    private let environment: AppEnvironment

    /// The app's environment: in debug builds with the parity probe, which sets the clock, sees the
    /// network and records each screen the stack shows.
    public init() {
        let parity = ParityReport()
        #if DEBUG
            // Malformed seeded mocks are a seeding bug: the app stops rather than run without them.
            let probe = try! ParityProbe(report: parity)
            self.init(environment: AppEnvironment(clock: probe.clock, parity: parity, network: probe)) {
                probe.navigated(to: $0)
            }
        #else
            self.init(environment: AppEnvironment(parity: parity))
        #endif
    }

    /// The app on `environment`; `navigated` hears each screen the stack shows, the first included.
    public init(environment: AppEnvironment, navigated: @escaping @MainActor (String) -> Void = { _ in }) {
        self.environment = environment
        _navigation = State(initialValue: StackNavigator(root: RootView.launchRoute, onChange: navigated))
        navigated(RootView.launchRoute)
    }

    public var body: some View {
        NavigationStack(path: $navigation.path) {
            screen(navigation.root)
                .navigationDestination(for: String.self) { screen($0) }
        }
    }

    private func screen(_ route: String) -> some View {
        var routed = environment.at(route)
        routed.navigator = navigation
        return (FeatureRegistry.view(for: route, environment: routed) ?? AnyView(UnportedView(route: route)))
            .withoutNavigationBar()
    }
}

extension View {
    /// Screens draw their own headers, as the RN screens do.
    @ViewBuilder
    func withoutNavigationBar() -> some View {
        #if os(iOS)
            toolbar(.hidden, for: .navigationBar)
        #else
            self
        #endif
    }
}

/// The navigation stack the shell shows: its root route and the routes pushed over it.
@MainActor
@Observable
final class StackNavigator: AppNavigator {
    var root: String {
        didSet { onChange(current) }
    }
    // Also set by the stack itself, when a swipe or the back button pops a screen.
    var path: [String] = [] {
        didSet { onChange(current) }
    }
    @ObservationIgnored private let onChange: @MainActor (String) -> Void

    /// The route on screen.
    var current: String { path.last ?? root }

    init(root: String, onChange: @escaping @MainActor (String) -> Void = { _ in }) {
        self.root = root
        self.onChange = onChange
    }

    func push(_ route: String) { path.append(route) }
    func pop() { _ = path.popLast() }
    func reset(to route: String) {
        path = []
        root = route
    }
}

/// A route no feature draws yet.
struct UnportedView: View {
    let route: String

    var body: some View {
        Text(verbatim: route)
            .accessibilityIdentifier("Unported_Screen")
    }
}
