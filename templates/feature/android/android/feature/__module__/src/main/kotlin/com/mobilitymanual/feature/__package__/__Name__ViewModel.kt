package com.mobilitymanual.feature.__package__

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.mobilitymanual.core.AppEnvironment
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlin.time.Clock

/**
 * The same cases as `__Name__Model.Action` on iOS, capitalized (AND-ARCH-002). Serializable under the
 * iOS case names, so `rn2native feature drive` sends the same JSON to both platforms (AND-ARCH-003).
 */
@Serializable
sealed interface __Name__Action {
    @Serializable
    @SerialName("onAppear")
    data object OnAppear : __Name__Action
}

/** A value: serializable, so `rn2native feature drive` and `rn2native feature render` can read and write it (AND-ARCH-003). */
@Serializable
data class __Name__State(
    val appeared: Boolean = false,
)

/** Everything from outside the feature: clock, network, storage, SDKs (AND-ARCH-004). */
data class __Name__Dependencies(
    val clock: Clock,
) {
    /** The app's services, for the app shell (`__Name__Route(environment)`). */
    constructor(environment: AppEnvironment) : this(clock = environment.clock)
}

/**
 * `__feature__` in docs/parity-manifest.yaml. The surface is AND-ARCH-002: `send(action)` and a
 * read-only `state`, matching `__Name__Model` on iOS.
 */
class __Name__ViewModel(
    private val dependencies: __Name__Dependencies,
    initial: __Name__State = __Name__State(),
) : ViewModel() {
    private val mutableState = MutableStateFlow(initial)
    val state: StateFlow<__Name__State> = mutableState.asStateFlow()

    /** Handles one action. Join the returned job to wait for its effects (tests, `rn2native feature drive`). */
    fun send(action: __Name__Action): Job =
        viewModelScope.launch {
            when (action) {
                // RN's mount effect runs once per screen; LaunchedEffect runs each time the
                // destination re-enters composition (AND-ARCH-010).
                __Name__Action.OnAppear -> {
                    if (state.value.appeared) return@launch
                    mutableState.update { it.copy(appeared = true) }
                }
            }
        }
}
