package __app_package__.shell

import __namespace__.core.AppEnvironment
import androidx.compose.runtime.Composable
// port-scaffold: imports

/** Which feature draws each RN route. `rn2native scaffold apply` adds a branch for each feature's routes. */
object FeatureRegistry {
    fun content(route: String): (@Composable (AppEnvironment) -> Unit)? =
        when (route) {
            // port-scaffold: routes
            else -> null
        }
}
