package com.mobilitymanual.feature.__package__

import com.mobilitymanual.testing.renderStates
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/** `rn2native feature render __feature__ --platform android` runs this with RN2NATIVE_RENDER_DIR (and RN2NATIVE_RENDER_STATES) set. */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
// SDK 34: Robolectric needs Java 21 for SDK 35+, and the builds use Java 17. Compose draws the same.
@Config(sdk = [34], qualifiers = "w393dp-h852dp-xxhdpi")
class __Name__SnapshotTest {
    @Test fun rendersEveryState() {
        val images = renderStates("__feature__", STATES) { __Name__Screen(state = it, send = {}) }
        assertTrue(images.all { it.isFile })
    }

    private companion object {
        val STATES =
            mapOf(
                "initial" to __Name__State(),
                "appeared" to __Name__State(appeared = true),
            )
    }
}
