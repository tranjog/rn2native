import Foundation

/// The current time, injected so tests and parity runs control it.
public struct __Prefix__Clock: Sendable {
    public var now: @Sendable () -> Date

    public init(now: @escaping @Sendable () -> Date) {
        self.now = now
    }

    public static let system = __Prefix__Clock { Date() }

    public static func fixed(_ date: Date) -> __Prefix__Clock {
        __Prefix__Clock { date }
    }
}
