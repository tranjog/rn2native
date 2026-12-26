import __Prefix__TestSupport
import Testing

@testable import __Name__Feature

/// `rn2native feature render __feature__ --platform ios` runs this with RN2NATIVE_RENDER_DIR (and RN2NATIVE_RENDER_STATES) set.
@MainActor
struct __Name__Snapshots {
    static let states: [String: __Name__Model.State] = [
        "initial": .init(),
        "appeared": .init(appeared: true),
    ]

    @Test func rendersEveryState() throws {
        let images = try Render.states(Self.states) { __Name__Screen(state: $0) { _ in } }
        #expect(!images.isEmpty)
    }
}
