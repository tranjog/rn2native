package __namespace__.testing

import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.platform.LocalInspectionMode
import com.github.takahirom.roborazzi.ExperimentalRoborazziApi
import com.github.takahirom.roborazzi.RoborazziOptions
import com.github.takahirom.roborazzi.RoborazziTaskType
import com.github.takahirom.roborazzi.captureRoboImage
import kotlinx.serialization.json.Json
import kotlinx.serialization.serializer
import java.io.File

/**
 * Renders a feature's screen for named states on the JVM with Robolectric and Roborazzi, no device
 * (`rn2native feature render`). Call it from a Robolectric test.
 *
 * States come from `RN2NATIVE_RENDER_STATES` (a JSON object, name → state) when set, else from `defaults`.
 * Images go to `$RN2NATIVE_RENDER_DIR/<name>.png`, else to `build/rn2native-render/<feature>/`. They're for
 * iteration, never a parity verdict.
 */
inline fun <reified S> renderStates(
    feature: String,
    defaults: Map<String, S>,
    noinline content: @Composable (S) -> Unit,
): List<File> {
    val json = System.getenv("RN2NATIVE_RENDER_STATES")
    val states = if (json != null) Json.decodeFromString(serializer<Map<String, S>>(), json) else defaults
    return captureStates(feature, states, content)
}

/** Writes one image per state; [renderStates] picks the states. Record is the only task type used. */
@OptIn(ExperimentalRoborazziApi::class)
fun <S> captureStates(
    feature: String,
    states: Map<String, S>,
    content: @Composable (S) -> Unit,
): List<File> {
    val directory = System.getenv("RN2NATIVE_RENDER_DIR")?.let(::File) ?: File("build/rn2native-render/$feature")
    directory.mkdirs()
    return states.map { (name, state) ->
        val file = File(directory, "$name.png")
        // Inspection mode: composables with live work (a video player) draw a still frame, so the
        // screen goes idle and the JVM render finishes.
        captureRoboImage(file.path, RoborazziOptions(taskType = RoborazziTaskType.Record)) {
            CompositionLocalProvider(LocalInspectionMode provides true) { content(state) }
        }
        file
    }
}
