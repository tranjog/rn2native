package __namespace__.core

import kotlin.time.Clock

/**
 * What the app gives every feature: the services a feature's `<Name>Dependencies` are built from.
 * The app shell creates one and passes it to each feature's `<Name>Route(environment)`; tests build
 * the dependencies directly instead. Add a service here when a feature first needs one, as an
 * interface with the app's implementation behind it.
 */
data class AppEnvironment(
    val clock: Clock = Clock.System,
    /** Moves between screens: the app shell's stack. */
    val navigator: AppNavigator = NoNavigator,
    /** The RN route the feature's screen was opened with: the shell sets it for each screen it draws. */
    val route: String = "",
    /** What the app reports to the parity probe: state and stored values ([ParityReport]). */
    val parity: ParityReport = ParityReport(),
    /** The probe's view of the network, for the API client: mocks and the request trace. Null in release builds. */
    val network: NetworkObserver? = null,
) {
    /** This environment for a screen opened at [route]. */
    fun at(route: String): AppEnvironment = copy(route = route)
}

/** Navigation between RN routes, by name, as the RN app's navigator moves. */
interface AppNavigator {
    fun push(route: String)

    fun pop()

    /** Replaces the whole stack with [route], as a reset does (signing in or out). */
    fun reset(route: String)
}

/** A navigator that goes nowhere: previews and tests. */
object NoNavigator : AppNavigator {
    override fun push(route: String) = Unit

    override fun pop() = Unit

    override fun reset(route: String) = Unit
}
