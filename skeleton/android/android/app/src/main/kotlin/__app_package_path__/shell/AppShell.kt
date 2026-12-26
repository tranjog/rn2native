package __app_package__.shell

import __namespace__.core.AppEnvironment
import __namespace__.core.AppNavigator
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.text.BasicText
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.snapshots.SnapshotStateList
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag

/** The screen the RN app shows a new install. */
const val LAUNCH_ROUTE = "__launch_route__"

/** The app: a stack of RN routes, each drawn by the feature [FeatureRegistry] names. */
@Composable
fun AppShell(
    environment: AppEnvironment,
    modifier: Modifier = Modifier,
    launchRoute: String = LAUNCH_ROUTE,
    onNavigated: (String) -> Unit = {},
) {
    val stack = remember { mutableStateListOf(launchRoute) }
    val navigator = remember(stack) { StackNavigator(stack) }
    BackHandler(enabled = stack.size > 1) { navigator.pop() }
    val route = stack.last()
    val navigated by rememberUpdatedState(onNavigated)
    LaunchedEffect(route, stack.size) { navigated(route) }
    Box(modifier.fillMaxSize()) {
        key(stack.size, route) {
            val content = FeatureRegistry.content(route)
            if (content != null) content(environment.copy(navigator = navigator).at(route)) else UnportedScreen(route)
        }
    }
}

/** Moves through the shell's stack of routes. */
class StackNavigator(
    private val stack: SnapshotStateList<String>,
) : AppNavigator {
    override fun push(route: String) {
        stack.add(route)
    }

    override fun pop() {
        if (stack.size > 1) stack.removeAt(stack.lastIndex)
    }

    override fun reset(route: String) {
        stack.clear()
        stack.add(route)
    }
}

/** A route no feature draws yet. */
@Composable
private fun UnportedScreen(route: String) {
    BasicText(route, Modifier.testTag("Unported_Screen"))
}
