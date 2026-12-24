import Core
import Foundation
import MMTestSupport
import Testing

@testable import __Name__Feature

/// `mm feature drive __feature__ --platform ios` runs this with MM_DRIVE_ACTIONS and MM_DRIVE_OUT set;
/// otherwise it does nothing.
@MainActor
struct __Name__Drive {
    @Test func drive() async throws {
        let clock = MMClock.fixed(Date(timeIntervalSince1970: 1_794_038_400))
        let model = __Name__Model(dependencies: .init(clock: clock))
        try await Drive.run(
            send: { (action: __Name__Model.Action) in await model.send(action).value },
            state: { model.state }
        )
    }
}
