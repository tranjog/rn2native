// port-scaffold: imports
import Core
import SwiftUI

/// Which feature draws each route. `rn2native scaffold apply feature` adds a case for each route of
/// the feature's screens. Routes with no case yet show `UnportedScreen`.
@MainActor
enum FeatureRegistry {
    static func view(for route: AppRoute, environment: AppEnvironment) -> AnyView? {
        _ = environment
        switch route.name {
        // port-scaffold: routes
        default:
            return nil
        }
    }
}
