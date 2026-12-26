package __namespace__.testing

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.serializer
import java.io.File

/**
 * Sends actions to a ViewModel with no UI, for `rn2native feature drive`.
 *
 * `RN2NATIVE_DRIVE_ACTIONS` is a JSON array of actions in the iOS form (`{"onAppear": {}}`), turned into
 * kotlinx's `{"type": "onAppear"}` for the sealed Action class. The state after each action is written
 * to `RN2NATIVE_DRIVE_OUT` as `{"states": [...]}`. Without both variables it does nothing.
 */
suspend inline fun <reified A, reified S> driveActions(
    noinline send: suspend (A) -> Unit,
    noinline current: () -> S,
): Int {
    val json = System.getenv("RN2NATIVE_DRIVE_ACTIONS") ?: return 0
    val out = System.getenv("RN2NATIVE_DRIVE_OUT") ?: return 0
    val states =
        Json.parseToJsonElement(json).jsonArray.map { element ->
            send(Json.decodeFromJsonElement(serializer<A>(), toKotlinx(element)))
            Json.encodeToJsonElement(serializer<S>(), current())
        }
    File(out).writeText(JsonObject(mapOf("states" to JsonArray(states))).toString())
    return states.size
}

/** `{"name": {fields}}` → `{"type": "name", fields}`. */
fun toKotlinx(action: JsonElement): JsonElement {
    val (name, fields) = action.jsonObject.entries.single()
    return JsonObject(mapOf("type" to JsonPrimitive(name)) + fields.jsonObject)
}
