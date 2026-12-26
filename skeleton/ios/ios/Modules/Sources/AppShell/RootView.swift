import Core
import SwiftUI

/// The app: a navigation stack of RN routes, each drawn by the feature FeatureRegistry names. It opens on
/// `launchRoute`, the screen the RN app shows a new install.
public struct RootView: View {
    public static let launchRoute = "__launch_route__"

    @State private var navigation = StackNavigator(root: RootView.launchRoute)
    private let environment: AppEnvironment

    public init(environment: AppEnvironment = AppEnvironment()) {
        self.environment = environment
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
    var root: String
    var path: [String] = []

    init(root: String) {
        self.root = root
    }

    func push(_ route: String) { path.append(route) }
    func pop() { _ = path.popLast() }
    func reset(to route: String) {
        root = route
        path = []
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
