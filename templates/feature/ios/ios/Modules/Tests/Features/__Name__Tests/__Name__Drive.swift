import Core
import Foundation
import __Prefix__TestSupport
import Testing

@testable import __Name__Feature

/// `rn2native feature drive __feature__ --platform ios` runs this with RN2NATIVE_DRIVE_ACTIONS and RN2NATIVE_DRIVE_OUT set;
/// otherwise it does nothing.
@MainActor
struct __Name__Drive {
    @Test func drive() async throws {
        let clock = __Prefix__Clock.fixed(Date(timeIntervalSince1970: 1_794_038_400))
        let model = __Name__Model(dependencies: .init(clock: clock))
        try await Drive.run(
            send: { (action: __Name__Model.Action) in await model.send(action).value },
            state: { model.state }
        )
    }
}
