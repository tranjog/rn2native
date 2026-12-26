// port-scaffold: imports
import Core
import SwiftUI

/// Which feature draws each RN route. `rn2native scaffold apply` adds a case for each feature's routes.
@MainActor
public enum FeatureRegistry {
    public static func view(for route: String, environment: AppEnvironment) -> AnyView? {
        switch route {
        // port-scaffold: routes
        default:
            return nil
        }
    }
}
