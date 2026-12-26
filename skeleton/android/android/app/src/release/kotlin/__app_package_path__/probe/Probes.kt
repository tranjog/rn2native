package __app_package__.probe

import __namespace__.core.ParityReport
import android.content.Context

/** Release builds carry no parity probe. */
object Probes {
    @Suppress("UNUSED_PARAMETER", "FunctionOnlyReturningConstant")
    fun start(
        context: Context,
        report: ParityReport,
    ): AppProbe? = null
}
