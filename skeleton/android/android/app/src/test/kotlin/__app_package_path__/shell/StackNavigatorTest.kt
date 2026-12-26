package __app_package__.shell

import androidx.compose.runtime.mutableStateListOf
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class StackNavigatorTest {
    @Test fun theNavigatorMovesThroughRoutes() {
        val stack = mutableStateListOf("A")
        val navigator = StackNavigator(stack)
        navigator.push("B")
        navigator.push("C")
        navigator.pop()
        assertEquals(listOf("A", "B"), stack.toList())
        navigator.reset("D")
        assertEquals(listOf("D"), stack.toList())
        navigator.pop()
        assertEquals(listOf("D"), stack.toList())
    }

    @Test fun anUnknownRouteHasNoFeature() {
        assertNull(FeatureRegistry.content("no-such-route"))
    }
}
