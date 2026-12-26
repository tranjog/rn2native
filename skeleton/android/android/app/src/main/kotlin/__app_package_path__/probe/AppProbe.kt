package __app_package__.probe

import __namespace__.core.NetworkObserver
import kotlin.time.Clock

/** The parity probe as the app sees it; debug builds only ([Probes]). */
interface AppProbe {
    /** The app's clock: the seeded start time running on, or the system clock. */
    val clock: Clock

    /** Mocks and the request trace, for the API client. */
    val network: NetworkObserver

    /** The focused screen changed. */
    fun navigated(route: String)
}
