package __namespace__.core

import org.junit.Assert.assertEquals
import org.junit.Test

class AppEnvironmentTest {
    @Test fun aScreenGetsItsRoute() {
        val environment = AppEnvironment()
        assertEquals("Home", environment.at("Home").route)
        assertEquals("", environment.route)
    }
}
