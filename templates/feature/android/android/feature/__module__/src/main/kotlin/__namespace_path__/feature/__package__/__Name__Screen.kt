package __namespace__.feature.__package__

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.ui.Modifier
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import __namespace__.core.AppEnvironment
import __namespace__.designsystem.generated.__Prefix__Colors

/** Draws a state and reports actions; holds no ViewModel (AND-ARCH-005). Snapshots render this directly. */
@Composable
fun __Name__Screen(
    state: __Name__State,
    send: (__Name__Action) -> Unit,
    modifier: Modifier = Modifier,
) {
    Box(modifier.fillMaxSize().background(__Prefix__Colors.background))
}

/** How the app shell shows the feature (its FeatureRegistry): one ViewModel per shown screen. */
@Composable
fun __Name__Route(
    environment: AppEnvironment,
    modifier: Modifier = Modifier,
) = __Name__Route(viewModel { __Name__ViewModel(__Name__Dependencies(environment)) }, modifier)

/** Binds the ViewModel to the screen. */
@Composable
fun __Name__Route(
    viewModel: __Name__ViewModel,
    modifier: Modifier = Modifier,
) {
    val state by viewModel.state.collectAsStateWithLifecycle()
    LaunchedEffect(viewModel) { viewModel.send(__Name__Action.OnAppear) }
    __Name__Screen(state = state, send = { viewModel.send(it) }, modifier = modifier)
}
