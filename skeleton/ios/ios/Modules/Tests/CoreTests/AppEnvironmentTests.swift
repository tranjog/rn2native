import Foundation
import Testing

@testable import Core

@MainActor
struct AppEnvironmentTests {
    @Test func aScreenGetsItsRoute() {
        let environment = AppEnvironment(clock: .fixed(Date(timeIntervalSince1970: 0)))
        #expect(environment.at("Home").route == "Home")
        #expect(environment.route.isEmpty)
    }
}
