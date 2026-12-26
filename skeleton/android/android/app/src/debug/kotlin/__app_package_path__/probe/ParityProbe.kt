package __app_package__.probe

import __namespace__.core.NetworkMock
import __namespace__.core.NetworkObserver
import __namespace__.core.ParityReport
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import java.io.File
import kotlin.time.Clock
import kotlin.time.Instant

/**
 * The parity probe (debug builds only), for `rn2native parity` (rn2native's docs/parity-probe.md).
 * Its records are files in [directory]:
 * - `state.json`: `{"schema": "rn2native-parity-state/1", "route": …}` and the app's [ParityReport]
 *   state values, rewritten on every change of screen, request and report.
 * - `persisted.json`: `{"schema": "rn2native-parity-persisted/1"}` and the report's stored values.
 * - `network-trace.jsonl`: one line per request, the last 1000.
 *
 * It applies what the runner seeded there before a flow: `config.clock` (the app's clock starts at
 * that time and runs on) and `config.mocks` (`hold`, `empty` and `fail`, by request name). With
 * neither, it changes nothing the app does.
 */
class ParityProbe(
    private val directory: File,
    private val report: ParityReport,
    now: () -> Instant,
) : AppProbe,
    NetworkObserver {
    /** The runner seeded the app since its last launch: seeding clears the records, so there's no `state.json` yet. */
    val seeded: Boolean

    override val clock: Clock
    override val network: NetworkObserver get() = this

    private val mocks: Map<String, NetworkMock>
    private var route: String? = null
    private val trace = ArrayDeque<String>()

    init {
        directory.mkdirs()
        seeded = !File(directory, STATE).exists()
        mocks = parseMocks(read(MOCKS))
        val start = read(CLOCK)?.trim()?.let(Instant::parse)
        clock =
            if (start == null) {
                object : Clock {
                    override fun now(): Instant = now()
                }
            } else {
                val offset = start - now()
                object : Clock {
                    override fun now(): Instant = now() + offset
                }
            }
        report.onChange = ::write
    }

    override fun navigated(route: String) {
        this.route = route
        write()
    }

    override fun mock(name: String): NetworkMock? = mocks[name]

    override fun record(line: JsonObject) {
        trace.addLast(redact(JsonObject(line + ("route" to (route?.let(::JsonPrimitive) ?: JsonNull)))).toString())
        while (trace.size > MAX_TRACE_LINES) trace.removeFirst()
        save(TRACE, trace.joinToString("\n", postfix = "\n"))
        write()
    }

    /** Rewrites `state.json` and `persisted.json` now. */
    fun write() {
        val state = mapOf("schema" to JsonPrimitive("rn2native-parity-state/1"), "route" to (route?.let(::JsonPrimitive) ?: JsonNull))
        save(STATE, JsonObject((state + report.state).toSortedMap()).toString())
        val persisted = mapOf("schema" to JsonPrimitive("rn2native-parity-persisted/1"))
        save(PERSISTED, JsonObject((persisted + report.stored).toSortedMap()).toString())
    }

    private fun read(name: String): String? = File(directory, name).takeIf { it.isFile }?.readText()

    private fun save(
        name: String,
        text: String,
    ) = File(directory, name).writeText(text)

    companion object {
        const val STATE = "state.json"
        const val PERSISTED = "persisted.json"
        const val TRACE = "network-trace.jsonl"
        const val CLOCK = "config.clock"
        const val MOCKS = "config.mocks"
        const val MAX_TRACE_LINES = 1000

        /** Keys whose values never reach a record. */
        private val SECRET = Regex("pass(word)?|token|jwt|secret|authorization|cookie", RegexOption.IGNORE_CASE)

        fun redact(value: JsonElement): JsonElement =
            when (value) {
                is JsonObject -> JsonObject(value.mapValues { (key, inner) -> if (SECRET.containsMatchIn(key)) JsonPrimitive("<redacted>") else redact(inner) })
                is JsonArray -> JsonArray(value.map(::redact))
                else -> value
            }

        /** `{"hold": [names], "empty": [names], "fail": [names], …}`; other fields are the app's own. Throws when malformed. */
        fun parseMocks(text: String?): Map<String, NetworkMock> {
            if (text.isNullOrBlank()) return emptyMap()
            val mocks = Json.parseToJsonElement(text).jsonObject
            return NetworkMock.entries
                .flatMap { kind ->
                    mocks[kind.name.lowercase()]?.jsonArray.orEmpty().map { it.jsonPrimitive.content to kind }
                }.toMap()
        }
    }
}
