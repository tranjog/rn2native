import Core
import Testing

@testable import AppShell

@MainActor
struct FeatureRegistryTests {
    @Test func anUnknownRouteHasNoFeature() {
        #expect(FeatureRegistry.view(for: "no-such-route", environment: AppEnvironment()) == nil)
    }

    @Test func theNavigatorMovesThroughRoutes() {
        let navigator = StackNavigator(root: "A")
        navigator.push("B")
        navigator.push("C")
        navigator.pop()
        #expect(navigator.path == ["B"])
        navigator.reset(to: "D")
        #expect(navigator.root == "D" && navigator.path.isEmpty)
    }
}
