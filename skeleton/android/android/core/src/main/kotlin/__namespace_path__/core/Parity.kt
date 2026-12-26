package __namespace__.core

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.serializer

/**
 * What the app reports to the parity probe, which debug builds write for `rn2native parity`
 * (rn2native's docs/parity-probe.md). Report what users see and what the app decides on, under the
 * names the project's `rn-state` and `rn-persisted` hooks give the RN app's state. Release builds
 * have no probe: the values are kept and never read.
 */
class ParityReport {
    /** State values by name: `state.json` beside the route. */
    var state: Map<String, JsonElement> = emptyMap()
        private set

    /** Stored values by name: `persisted.json`, what a journey stored. */
    var stored: Map<String, JsonElement> = emptyMap()
        private set

    /** Called after a value changes: the probe rewrites its records. */
    var onChange: () -> Unit = {}

    /** Sets the state value [name]. */
    inline fun <reified T> report(
        name: String,
        value: T,
    ) = reportJson(name, Json.encodeToJsonElement(serializer<T>(), value))

    /** Sets the stored value [name]. */
    inline fun <reified T> store(
        name: String,
        value: T,
    ) = storeJson(name, Json.encodeToJsonElement(serializer<T>(), value))

    fun reportJson(
        name: String,
        value: JsonElement,
    ) {
        if (state[name] == value) return
        state = state + (name to value)
        onChange()
    }

    fun storeJson(
        name: String,
        value: JsonElement,
    ) {
        if (stored[name] == value) return
        stored = stored + (name to value)
        onChange()
    }
}

/** How the probe answers a request a flow mocks (`# hold:`, `# empty:`, `# fail:`). */
enum class NetworkMock {
    /** Recorded, never answered: a loading state stays on screen. */
    Hold,

    /** Sent, with the response's top-level lists emptied. */
    Empty,

    /** Never sent, answered with an error. */
    Fail,
}

/**
 * The network client's side of the probe: it names each request (a GraphQL operation, or an endpoint
 * from `shared/api/endpoints.json`), asks for a mock, and records the request.
 */
interface NetworkObserver {
    /** The mock for the request named [name], or null to send it. */
    fun mock(name: String): NetworkMock?

    /**
     * Records one request as a line of the trace: `{"kind": "http", "method", "url", "body", "status"}`
     * or `{"operationName", "operationType", "variables", "errors"}`. The probe adds the route and
     * redacts secrets.
     */
    fun record(line: JsonObject)
}
