package __app_package__.probe

import __namespace__.core.NetworkMock
import __namespace__.core.ParityReport
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.nio.file.Files
import kotlin.time.Instant

class ParityProbeTest {
    private fun directory(vararg files: Pair<String, String>): File =
        Files.createTempDirectory("probe").toFile().also { dir -> files.forEach { (name, text) -> File(dir, name).writeText(text) } }

    private val epoch = Instant.fromEpochSeconds(0)

    @Test fun theSeededClockStartsAtTheSeededTime() {
        val probe = ParityProbe(directory(ParityProbe.CLOCK to "2026-11-07T08:00:00Z"), ParityReport()) { epoch }
        assertEquals(Instant.parse("2026-11-07T08:00:00Z"), probe.clock.now())
        assertTrue(probe.seeded)
    }

    @Test fun stateHoldsTheRouteAndReportedValues() {
        val dir = directory()
        val report = ParityReport()
        val probe = ParityProbe(dir, report) { epoch }
        probe.navigated("Login")
        report.report("signedIn", false)
        report.store("theme", "dark")
        val state = Json.parseToJsonElement(File(dir, ParityProbe.STATE).readText()).jsonObject
        assertEquals("rn2native-parity-state/1", state["schema"]?.jsonPrimitive?.content)
        assertEquals("Login", state["route"]?.jsonPrimitive?.content)
        assertEquals(JsonPrimitive(false), state["signedIn"])
        val persisted = Json.parseToJsonElement(File(dir, ParityProbe.PERSISTED).readText()).jsonObject
        assertEquals("dark", persisted["theme"]?.jsonPrimitive?.content)
    }

    @Test fun requestsAreTracedWithTheRouteAndSecretsRedacted() {
        val dir = directory(ParityProbe.MOCKS to """{"hold": ["Feed"], "fail": ["Login"]}""")
        val probe = ParityProbe(dir, ParityReport()) { epoch }
        assertEquals(NetworkMock.Hold, probe.mock("Feed"))
        assertEquals(NetworkMock.Fail, probe.mock("Login"))
        assertNull(probe.mock("Other"))
        probe.navigated("Login")
        probe.record(
            buildJsonObject {
                put("kind", "http")
                put("body", buildJsonObject { put("password", "x") })
            },
        )
        val line = File(dir, ParityProbe.TRACE).readText()
        assertTrue(line, line.contains(""""route":"Login""""))
        assertTrue(line, line.contains(""""password":"<redacted>""""))
    }

    @Test fun malformedMocksStopTheApp() {
        assertThrows(IllegalArgumentException::class.java) {
            ParityProbe(directory(ParityProbe.MOCKS to """{"hold": "Feed"}"""), ParityReport()) { epoch }
        }
    }
}
