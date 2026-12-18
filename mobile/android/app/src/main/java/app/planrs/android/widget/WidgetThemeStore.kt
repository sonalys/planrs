package app.planrs.android.widget

import android.appwidget.AppWidgetManager
import android.content.Context
import androidx.compose.ui.graphics.Color
import androidx.glance.color.ColorProvider as dayNightColorProvider
import androidx.glance.unit.ColorProvider
import org.json.JSONObject
import java.io.File

enum class WidgetAppearance {
    SYSTEM,
    LIGHT,
    DARK;

    companion object {
        fun parse(raw: String?): WidgetAppearance {
            return when (raw?.trim()?.uppercase()) {
                "LIGHT" -> LIGHT
                "DARK" -> DARK
                else -> SYSTEM
            }
        }
    }
}

data class WidgetThemeConfig(
    val followAppTheme: Boolean = true,
    val appearance: WidgetAppearance = WidgetAppearance.SYSTEM,
    val cornerRadiusDp: Int = WidgetThemeStore.DEFAULT_CORNER_RADIUS_DP
)

data class WidgetThemeVariantArgb(
    val surface: Int,
    val rowSurface: Int,
    val text: Int,
    val muted: Int,
    val border: Int,
    val accent: Int,
    val accentBg: Int,
    val good: Int,
    val goodBg: Int,
    val warn: Int,
    val warnBg: Int,
    val bad: Int,
    val badBg: Int
)

data class AppWidgetTheme(
    val name: String,
    val preference: String,
    val lockedScheme: String?,
    val light: WidgetThemeVariantArgb,
    val dark: WidgetThemeVariantArgb
)

data class ResolvedColorPair(
    val day: Int,
    val night: Int
) {
    fun toColorProvider(): ColorProvider = dayNightColorProvider(day = Color(day), night = Color(night))

    fun forDarkMode(isDark: Boolean): Color = Color(if (isDark) night else day)
}

data class ResolvedWidgetTheme(
    val useMaterialSurface: Boolean,
    val surface: ResolvedColorPair,
    val text: ResolvedColorPair,
    val muted: ResolvedColorPair,
    val divider: ResolvedColorPair,
    val accent: ResolvedColorPair,
    val overdueRowBg: ResolvedColorPair,
    val overdueBadgeBg: ResolvedColorPair,
    val overdueFg: ResolvedColorPair,
    val dueRowBg: ResolvedColorPair,
    val dueBadgeBg: ResolvedColorPair,
    val dueFg: ResolvedColorPair,
    val doneRowBg: ResolvedColorPair,
    val doneBadgeBg: ResolvedColorPair,
    val doneFg: ResolvedColorPair,
    val pendingBadgeBg: ResolvedColorPair,
    val pendingFg: ResolvedColorPair,
    val upcomingRowBg: ResolvedColorPair,
    val upcomingBadgeBg: ResolvedColorPair,
    val upcomingFg: ResolvedColorPair,
    val checkboxOutline: ResolvedColorPair
)

object WidgetThemeStore {
    const val MIN_CORNER_RADIUS_DP = 0
    const val MAX_CORNER_RADIUS_DP = 32
    const val DEFAULT_CORNER_RADIUS_DP = 22
    const val DEFAULT_PINNED_CORNER_RADIUS_DP = 16

    private const val PREFS_NAME = "planrs_widget_theme_prefs"
    private const val APP_THEME_FILENAME = "widget_app_theme.json"
    private const val MAX_JSON_BYTES = 16 * 1024
    private const val KEY_FOLLOW_PREFIX = "follow_app_"
    private const val KEY_APPEARANCE_PREFIX = "appearance_"
    private const val KEY_CORNER_RADIUS_PREFIX = "corner_radius_"

    val DEFAULT_APP_LIGHT = WidgetThemeVariantArgb(
        surface = 0xFFFFFFFF.toInt(),
        rowSurface = 0xFFF6F6F3.toInt(),
        text = 0xFF37352F.toInt(),
        muted = 0xFF676662.toInt(),
        border = 0xFFE5E5E1.toInt(),
        accent = 0xFF1A6FC7.toInt(),
        accentBg = 0xFFE7F0FB.toInt(),
        good = 0xFF0F7B4F.toInt(),
        goodBg = 0xFFE5F5EC.toInt(),
        warn = 0xFF8C580A.toInt(),
        warnBg = 0xFFFDF1D8.toInt(),
        bad = 0xFFB42318.toInt(),
        badBg = 0xFFFDE8E7.toInt()
    )

    val DEFAULT_APP_DARK = WidgetThemeVariantArgb(
        surface = 0xFF252525.toInt(),
        rowSurface = 0xFF2B2B29.toInt(),
        text = 0xFFE9E9E7.toInt(),
        muted = 0xFFA1A19E.toInt(),
        border = 0xFF363633.toInt(),
        accent = 0xFF6EA8FF.toInt(),
        accentBg = 0xFF1F2D40.toInt(),
        good = 0xFF7CD8A7.toInt(),
        goodBg = 0xFF123226.toInt(),
        warn = 0xFFF0C374.toInt(),
        warnBg = 0xFF35290F.toInt(),
        bad = 0xFFFF9B91.toInt(),
        badBg = 0xFF3A1511.toInt()
    )

    val STANDARD_LIGHT = WidgetThemeVariantArgb(
        surface = 0xFFFFFFFF.toInt(),
        rowSurface = 0xFFF7F7FA.toInt(),
        text = 0xFF1C1B1F.toInt(),
        muted = 0xFF5F5E64.toInt(),
        border = 0xFFE3E2E8.toInt(),
        accent = 0xFF1A6FC7.toInt(),
        accentBg = 0xFFE7F0FB.toInt(),
        good = 0xFF0F7B4F.toInt(),
        goodBg = 0xFFE5F5EC.toInt(),
        warn = 0xFF8C580A.toInt(),
        warnBg = 0xFFFDF1D8.toInt(),
        bad = 0xFFB42318.toInt(),
        badBg = 0xFFFDE8E7.toInt()
    )

    val STANDARD_DARK = WidgetThemeVariantArgb(
        surface = 0xFF1C1D20.toInt(),
        rowSurface = 0xFF24262A.toInt(),
        text = 0xFFE6E1E5.toInt(),
        muted = 0xFFA5A3AC.toInt(),
        border = 0xFF34363C.toInt(),
        accent = 0xFF6EA8FF.toInt(),
        accentBg = 0xFF1F2D40.toInt(),
        good = 0xFF7CD8A7.toInt(),
        goodBg = 0xFF123226.toInt(),
        warn = 0xFFF0C374.toInt(),
        warnBg = 0xFF35290F.toInt(),
        bad = 0xFFFF9B91.toInt(),
        badBg = 0xFF3A1511.toInt()
    )

    private val lock = Any()

    fun appThemeFile(context: Context): File = File(context.filesDir, APP_THEME_FILENAME)

    fun clampCornerRadiusDp(value: Int): Int = value.coerceIn(MIN_CORNER_RADIUS_DP, MAX_CORNER_RADIUS_DP)

    fun readConfig(
        context: Context,
        appWidgetId: Int,
        defaultCornerRadiusDp: Int = DEFAULT_CORNER_RADIUS_DP
    ): WidgetThemeConfig {
        val fallbackRadius = clampCornerRadiusDp(defaultCornerRadiusDp)
        if (appWidgetId == AppWidgetManager.INVALID_APPWIDGET_ID) {
            return WidgetThemeConfig(cornerRadiusDp = fallbackRadius)
        }
        val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        val follow = prefs.getBoolean("$KEY_FOLLOW_PREFIX$appWidgetId", true)
        val appearance = WidgetAppearance.parse(prefs.getString("$KEY_APPEARANCE_PREFIX$appWidgetId", null))
        val cornerRadiusDp = clampCornerRadiusDp(prefs.getInt("$KEY_CORNER_RADIUS_PREFIX$appWidgetId", fallbackRadius))
        return WidgetThemeConfig(
            followAppTheme = follow,
            appearance = appearance,
            cornerRadiusDp = cornerRadiusDp
        )
    }

    fun saveConfig(context: Context, appWidgetId: Int, config: WidgetThemeConfig) {
        if (appWidgetId == AppWidgetManager.INVALID_APPWIDGET_ID) return
        context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            .edit()
            .putBoolean("$KEY_FOLLOW_PREFIX$appWidgetId", config.followAppTheme)
            .putString("$KEY_APPEARANCE_PREFIX$appWidgetId", config.appearance.name)
            .putInt("$KEY_CORNER_RADIUS_PREFIX$appWidgetId", clampCornerRadiusDp(config.cornerRadiusDp))
            .apply()
        WidgetSnapshotStore.bumpRevision()
    }

    fun deleteConfigs(context: Context, appWidgetIds: IntArray) {
        if (appWidgetIds.isEmpty()) return
        val editor = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE).edit()
        for (id in appWidgetIds) {
            editor.remove("$KEY_FOLLOW_PREFIX$id")
            editor.remove("$KEY_APPEARANCE_PREFIX$id")
            editor.remove("$KEY_CORNER_RADIUS_PREFIX$id")
        }
        editor.apply()
    }

    fun saveAppThemeJson(context: Context, rawJson: String) {
        synchronized(lock) {
            saveAppThemeJsonToFile(appThemeFile(context), rawJson)
        }
    }

    fun saveAppThemeJsonToFile(target: File, rawJson: String) {
        if (rawJson.toByteArray(Charsets.UTF_8).size > MAX_JSON_BYTES) return
        val parent = target.parentFile
        if (parent != null && !parent.exists()) parent.mkdirs()
        val tmp = File(target.parentFile, "${target.name}.tmp")
        tmp.writeText(rawJson, Charsets.UTF_8)
        if (!tmp.renameTo(target)) {
            tmp.copyTo(target, overwrite = true)
            tmp.delete()
        }
        WidgetSnapshotStore.bumpRevision()
    }

    fun readAppTheme(context: Context): AppWidgetTheme? = synchronized(lock) {
        readAppThemeFromFile(appThemeFile(context))
    }

    fun readAppThemeFromFile(file: File): AppWidgetTheme? {
        if (!file.isFile || file.length() <= 0L || file.length() > MAX_JSON_BYTES) return null
        return try {
            parseAppThemeJson(file.readText(Charsets.UTF_8))
        } catch (_: Exception) {
            null
        }
    }

    fun parseAppThemeJson(raw: String): AppWidgetTheme? {
        return try {
            val obj = JSONObject(raw)
            val name = obj.optString("name", "Default").trim().ifEmpty { "Default" }
            val preference = obj.optString("preference", "system").trim().lowercase()
            val lockedRaw = obj.optString("lockedScheme", "").trim().lowercase()
            val lockedScheme = if (lockedRaw == "light" || lockedRaw == "dark") lockedRaw else null
            val light = parseVariant(obj.optJSONObject("light"), DEFAULT_APP_LIGHT)
            val dark = parseVariant(obj.optJSONObject("dark"), DEFAULT_APP_DARK)
            AppWidgetTheme(
                name = name,
                preference = if (preference == "light" || preference == "dark") preference else "system",
                lockedScheme = lockedScheme,
                light = light,
                dark = dark
            )
        } catch (_: Exception) {
            null
        }
    }

    private fun parseVariant(obj: JSONObject?, fallback: WidgetThemeVariantArgb): WidgetThemeVariantArgb {
        if (obj == null) return fallback
        return WidgetThemeVariantArgb(
            surface = parseHexColorArgb(obj.optString("surface", ""), fallback.surface),
            rowSurface = parseHexColorArgb(obj.optString("rowSurface", ""), fallback.rowSurface),
            text = parseHexColorArgb(obj.optString("text", ""), fallback.text),
            muted = parseHexColorArgb(obj.optString("muted", ""), fallback.muted),
            border = parseHexColorArgb(obj.optString("border", ""), fallback.border),
            accent = parseHexColorArgb(obj.optString("accent", ""), fallback.accent),
            accentBg = parseHexColorArgb(obj.optString("accentBg", ""), fallback.accentBg),
            good = parseHexColorArgb(obj.optString("good", ""), fallback.good),
            goodBg = parseHexColorArgb(obj.optString("goodBg", ""), fallback.goodBg),
            warn = parseHexColorArgb(obj.optString("warn", ""), fallback.warn),
            warnBg = parseHexColorArgb(obj.optString("warnBg", ""), fallback.warnBg),
            bad = parseHexColorArgb(obj.optString("bad", ""), fallback.bad),
            badBg = parseHexColorArgb(obj.optString("badBg", ""), fallback.badBg)
        )
    }

    fun parseHexColorArgb(hex: String?, fallbackArgb: Int): Int {
        val trimmed = hex?.trim().orEmpty()
        if (!trimmed.startsWith("#")) return fallbackArgb
        val raw = trimmed.substring(1)
        return try {
            when (raw.length) {
                6 -> (0xFF000000L or raw.toLong(16)).toInt()
                8 -> raw.toLong(16).toInt()
                else -> fallbackArgb
            }
        } catch (_: Exception) {
            fallbackArgb
        }
    }

    fun blendArgb(fg: Int, bg: Int, fgWeight: Float): Int {
        val w = fgWeight.coerceIn(0f, 1f)
        val inv = 1f - w
        val r = (((fg shr 16) and 0xFF) * w + ((bg shr 16) and 0xFF) * inv + 0.5f).toInt().coerceIn(0, 255)
        val g = (((fg shr 8) and 0xFF) * w + ((bg shr 8) and 0xFF) * inv + 0.5f).toInt().coerceIn(0, 255)
        val b = ((fg and 0xFF) * w + (bg and 0xFF) * inv + 0.5f).toInt().coerceIn(0, 255)
        return (0xFF shl 24) or (r shl 16) or (g shl 8) or b
    }

    fun resolveTheme(
        config: WidgetThemeConfig,
        appTheme: AppWidgetTheme?
    ): ResolvedWidgetTheme {
        val useMaterialSurface = !config.followAppTheme && config.appearance == WidgetAppearance.SYSTEM
        val lightSource = if (config.followAppTheme) {
            appTheme?.light ?: DEFAULT_APP_LIGHT
        } else {
            STANDARD_LIGHT
        }
        val darkSource = if (config.followAppTheme) {
            appTheme?.dark ?: DEFAULT_APP_DARK
        } else {
            STANDARD_DARK
        }

        val (day, night) = when (config.appearance) {
            WidgetAppearance.LIGHT -> Pair(lightSource, lightSource)
            WidgetAppearance.DARK -> Pair(darkSource, darkSource)
            WidgetAppearance.SYSTEM -> {
                if (config.followAppTheme) {
                    val effective = appTheme?.lockedScheme ?: appTheme?.preference ?: "system"
                    when (effective) {
                        "light" -> Pair(lightSource, lightSource)
                        "dark" -> Pair(darkSource, darkSource)
                        else -> Pair(lightSource, darkSource)
                    }
                } else {
                    Pair(lightSource, darkSource)
                }
            }
        }

        return ResolvedWidgetTheme(
            useMaterialSurface = useMaterialSurface,
            surface = ResolvedColorPair(day.surface, night.surface),
            text = ResolvedColorPair(day.text, night.text),
            muted = ResolvedColorPair(day.muted, night.muted),
            divider = ResolvedColorPair(day.border, night.border),
            accent = ResolvedColorPair(day.accent, night.accent),
            overdueRowBg = ResolvedColorPair(
                blendArgb(day.badBg, day.surface, 0.50f),
                blendArgb(night.badBg, night.surface, 0.50f)
            ),
            overdueBadgeBg = ResolvedColorPair(day.badBg, night.badBg),
            overdueFg = ResolvedColorPair(day.bad, night.bad),
            dueRowBg = ResolvedColorPair(
                blendArgb(day.warnBg, day.surface, 0.72f),
                blendArgb(night.warnBg, night.surface, 0.72f)
            ),
            dueBadgeBg = ResolvedColorPair(day.warnBg, night.warnBg),
            dueFg = ResolvedColorPair(day.warn, night.warn),
            doneRowBg = ResolvedColorPair(
                blendArgb(day.goodBg, day.surface, 0.48f),
                blendArgb(night.goodBg, night.surface, 0.48f)
            ),
            doneBadgeBg = ResolvedColorPair(day.goodBg, night.goodBg),
            doneFg = ResolvedColorPair(day.good, night.good),
            pendingBadgeBg = ResolvedColorPair(day.accentBg, night.accentBg),
            pendingFg = ResolvedColorPair(day.accent, night.accent),
            upcomingRowBg = ResolvedColorPair(day.rowSurface, night.rowSurface),
            upcomingBadgeBg = ResolvedColorPair(
                blendArgb(day.border, day.rowSurface, 0.65f),
                blendArgb(night.border, night.rowSurface, 0.65f)
            ),
            upcomingFg = ResolvedColorPair(day.muted, night.muted),
            checkboxOutline = ResolvedColorPair(
                blendArgb(day.muted, day.border, 0.55f),
                blendArgb(night.muted, night.border, 0.55f)
            )
        )
    }
}
