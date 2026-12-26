package __app_package__.probe

import __namespace__.core.ParityReport
import android.content.Context
import java.io.File
import kotlin.time.Clock

/** Debug builds start the parity probe on `files/rn2native-probe`, where `rn2native parity` reads it. */
object Probes {
    /** Malformed seeded mocks are a seeding bug, so the app refuses to start. Nullable, as in release. */
    fun start(
        context: Context,
        report: ParityReport,
    ): AppProbe? = ParityProbe(File(context.filesDir, "rn2native-probe"), report) { Clock.System.now() }
}
