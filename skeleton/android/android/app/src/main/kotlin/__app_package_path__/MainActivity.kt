package __app_package__

import __app_package__.probe.Probes
import __app_package__.shell.AppShell
import __namespace__.core.AppEnvironment
import __namespace__.core.ParityReport
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.testTagsAsResourceId
import kotlin.time.Clock

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        // Debug builds have the parity probe: it sets the clock, sees the network and hears each screen.
        val parity = ParityReport()
        val probe = Probes.start(application, parity)
        val environment = AppEnvironment(clock = probe?.clock ?: Clock.System, parity = parity, network = probe?.network)
        setContent {
            // Test tags double as resource ids, which Maestro's `id:` selects.
            AppShell(environment, Modifier.semantics { testTagsAsResourceId = true }, onNavigated = { probe?.navigated(it) })
        }
    }
}
