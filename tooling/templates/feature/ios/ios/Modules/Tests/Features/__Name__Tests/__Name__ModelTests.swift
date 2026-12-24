import Core
import Foundation
import Testing

@testable import __Name__Feature

/// Behavior tests for `__feature__`, written against the model's `send(_:)` and `state` only.
/// The clock reads 2026-11-07T08:00Z, as in the parity runs.
@MainActor
struct __Name__ModelTests {
    let model = __Name__Model(
        dependencies: .init(clock: .fixed(Date(timeIntervalSince1970: 1_794_038_400)))
    )

    @Test func appearingIsRecorded() async {
        await model.send(.onAppear).value
        #expect(model.state.appeared)
    }
}
