package com.mobilitymanual.mobility.shell

import androidx.compose.runtime.Composable
import com.mobilitymanual.core.AppEnvironment
import com.mobilitymanual.core.AppRoute
// port-scaffold: imports

/**
 * Which feature draws each route. `rn2native scaffold apply feature` adds a branch for each route of
 * the feature's screens. Routes with no branch yet show [UnportedScreen].
 */
object FeatureRegistry {
    fun content(route: AppRoute): (@Composable (AppEnvironment) -> Unit)? =
        when (route.name) {
            // port-scaffold: routes
            else -> null
        }
}
