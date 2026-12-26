package __namespace__.testing

import kotlin.time.Clock
import kotlin.time.Instant

/** A clock that always reads `instant` (AND-ARCH-004), 2026-11-07T08:00Z unless given. */
class FixedClock(
    private val instant: Instant = Instant.parse("2026-11-07T08:00:00Z"),
) : Clock {
    override fun now(): Instant = instant
}
