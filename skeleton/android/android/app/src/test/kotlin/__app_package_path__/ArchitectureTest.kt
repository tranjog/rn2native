package __app_package__

import com.lemonappdev.konsist.api.Konsist
import com.lemonappdev.konsist.api.declaration.KoFileDeclaration
import com.lemonappdev.konsist.api.provider.KoContainingFileProvider
import com.lemonappdev.konsist.api.provider.KoLocationProvider
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Before
import org.junit.Test
import java.io.File

/**
 * The lint half of docs/architecture-android.md. Each violation reads `AND-ARCH-nnn <path>:<line> <problem>`,
 * which rn2native lint turns into findings. Protected.
 */
class ArchitectureTest {
    private val scope = Konsist.scopeFromProject()
    private val features = scope.files.filter { "/feature/" in it.path && "/src/main/" in it.path }

    @Before fun featuresExist() = assumeTrue("no feature modules yet", features.isNotEmpty())

    @Test fun featuresDependOnCoreModulesOnly() {
        val imports =
            features.flatMap { file ->
                val own = file.packagee?.name.orEmpty()
                file.imports
                    .filter { it.name.startsWith("__namespace__.feature.") && !it.name.startsWith("$own.") }
                    .map { violation("AND-ARCH-001", it, "imports another feature: ${it.name}") }
            }
        val scripts =
            File(repoRoot, "android/feature")
                .listFiles()
                .orEmpty()
                .map { File(it, "build.gradle.kts") }
                .filter { it.isFile }
        val builds =
            scripts.flatMap { script ->
                script.readLines().mapIndexedNotNull { index, line ->
                    "AND-ARCH-001 ${script.relativeTo(repoRoot)}:${index + 1} depends on another feature"
                        .takeIf { FEATURE_PROJECT.containsMatchIn(line) }
                }
            }
        assertNone(imports + builds)
    }

    @Test fun viewModelsExposeSendAndReadOnlyState() {
        val violations =
            features.flatMap { it.classes() }.filter { it.name.endsWith("ViewModel") }.flatMap { viewModel ->
                val hasState =
                    viewModel.properties().any { it.name == "state" && it.isVal && it.type?.name?.startsWith("StateFlow") == true }
                val hasSend = viewModel.functions().any { it.name == "send" && it.parameters.size == 1 && it.returnType?.name == "Job" }
                listOfNotNull(
                    violation("AND-ARCH-002", viewModel, "${viewModel.name} must extend ViewModel")
                        .takeUnless { viewModel.hasParentWithName("ViewModel") },
                    violation("AND-ARCH-002", viewModel, "${viewModel.name} needs `val state: StateFlow<…State>`").takeUnless { hasState },
                    violation("AND-ARCH-002", viewModel, "${viewModel.name} needs `fun send(action: …Action): Job`").takeUnless { hasSend },
                )
            }
        assertNone(violations)
    }

    @Test fun stateAndActionsAreSerializable() =
        assertNone(
            features
                .flatMap { it.classes() }
                .filter { it.name.endsWith("State") }
                .filterNot { it.hasDataModifier && it.hasAnnotationWithName("Serializable") }
                .map { violation("AND-ARCH-003", it, "${it.name} must be a @Serializable data class") } +
                features
                    .flatMap { it.interfaces() }
                    .filter { it.name.endsWith("Action") && it.hasSealedModifier }
                    .filterNot { it.hasAnnotationWithName("Serializable") }
                    .map { violation("AND-ARCH-003", it, "${it.name} must be @Serializable, with @SerialName(<iOS case>) on each case") },
        )

    @Test fun screensTakeStateAndSendNeverAViewModel() =
        assertNone(
            features
                .flatMap { it.functions() }
                .filter { it.hasAnnotationWithName("Composable") && it.name.endsWith("Screen") }
                .filterNot { screen ->
                    val names = screen.parameters.map { it.name }
                    "state" in names && "send" in names && screen.parameters.none { it.type.name.endsWith("ViewModel") }
                }.map { violation("AND-ARCH-005", it, "${it.name} takes `state` and `send`, never a ViewModel") },
        )

    @Test fun noLiteralsOrAmbientDependencies() =
        assertNone(
            features.flatMap { file ->
                file.text.lines().flatMapIndexed { index, line ->
                    // A KDoc or block comment line may quote props (`buttonText="Sign in"`); it isn't code.
                    val code =
                        line.substringBefore("//").takeUnless { it.trimStart().startsWith("*") || it.trimStart().startsWith("/*") } ?: ""
                    FORBIDDEN.filter { it.pattern.containsMatchIn(code) }.map { "${it.id} ${file.repoPath}:${index + 1} ${it.problem}" }
                }
            },
        )

    private val repoRoot =
        File(
            scope.files
                .first()
                .path
                .substringBefore("/android/"),
        )

    private val KoFileDeclaration.repoPath get() = File(path).relativeTo(repoRoot).path

    /** Konsist's location is `<path>:<line>:<column>`. */
    private fun <T> violation(
        id: String,
        declaration: T,
        problem: String,
    ): String where T : KoLocationProvider, T : KoContainingFileProvider =
        "$id ${declaration.containingFile.repoPath}:${declaration.location.split(":").dropLast(1).last()} $problem"

    private fun assertNone(violations: List<String>) = assertTrue(violations.joinToString("\n"), violations.isEmpty())

    private class Forbidden(
        val id: String,
        val pattern: Regex,
        val problem: String,
    )

    private companion object {
        val FEATURE_PROJECT = Regex("""project\(\s*":feature:""")

        val FORBIDDEN =
            listOf(
                Forbidden(
                    "AND-ARCH-011",
                    Regex("""\bAndroidView\b|\bAndroidViewBinding\b|\bAndroidFragment\b|\bLayoutInflater\b|\bsetContentView\b|import android\.widget\."""),
                    "screens are Compose; an Android View goes in the design system, wrapped as a composable",
                ),
                Forbidden(
                    "AND-ARCH-004",
                    Regex(
                        """System\.currentTimeMillis|Clock\.System|\bDate\(\)|Instant\.now\(|SharedPreferences|java\.net\.URL|\bcoil3?\.|\bAsyncImage\b""",
                    ),
                    "reach the clock, network, storage and SDKs through the ViewModel's dependencies, not directly; remote images through the design system",
                ),
                Forbidden(
                    "AND-ARCH-006",
                    // Also a copy-like literal (a capital or a space, as the strings export takes copy
                    // to be) set as a copy field (`heading = "…"`), where ViewModels build screen
                    // state; a lowercase name such as a tab's "about" isn't copy.
                    Regex(
                        """\bText\(\s*"|\btext\s*=\s*"|contentDescription\s*=\s*"|""" +
                            """\b(?:heading|title|label|message|subtitle|buttonText|badge|placeholder|caption|body)\s*=\s*"[^"]*[A-Z ]""",
                    ),
                    "user-facing copy comes from R.string, never a string literal",
                ),
                Forbidden(
                    "AND-ARCH-007",
                    Regex("""\bColor\(\s*(0x|red\s*=|[0-9])|\bFontFamily\("""),
                    "colors and fonts come from __Prefix__Colors and __Prefix__Fonts, never literals",
                ),
                Forbidden("AND-ARCH-008", Regex("""testTag\(\s*""""), "test tags come from TestTags.<Group>.<key>, never a string literal"),
            )
    }
}
