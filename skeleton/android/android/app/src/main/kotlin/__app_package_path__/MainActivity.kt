package __app_package__

import __app_package__.shell.AppShell
import __namespace__.core.AppEnvironment
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.testTagsAsResourceId

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        setContent {
            // Test tags double as resource ids, which Maestro's `id:` selects.
            AppShell(AppEnvironment(), Modifier.semantics { testTagsAsResourceId = true })
        }
    }
}
