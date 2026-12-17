package app.planrs.android

import android.content.Context
import java.net.URI

object ServerOriginStore {
    private const val PREFS_NAME = "planrs_server_prefs"
    private const val KEY_SERVER_ORIGIN = "server_origin"
    private const val MAX_ORIGIN_LENGTH = 256

    fun normalizeHttpsOrigin(raw: String?): String? {
        val trimmed = raw?.trim()?.trimEnd('/') ?: return null
        if (trimmed.isEmpty() || trimmed.length > MAX_ORIGIN_LENGTH) return null
        if (trimmed.any { it.code < 0x20 || it.code == 0x7F }) return null
        val candidate = if ("://" in trimmed) trimmed else "https://$trimmed"
        val uri = try {
            URI(candidate)
        } catch (_: Exception) {
            return null
        }
        if (!"https".equals(uri.scheme, ignoreCase = true)) return null
        if (!uri.userInfo.isNullOrEmpty() || !uri.query.isNullOrEmpty() || !uri.fragment.isNullOrEmpty()) {
            return null
        }
        val path = uri.rawPath ?: ""
        if (path.isNotEmpty() && path != "/") return null
        val host = uri.host?.lowercase() ?: return null
        if (host.isEmpty()) return null
        val port = uri.port
        if (port == 0 || port > 65535) return null
        val normalized = if (port == -1 || port == 443) {
            "https://$host"
        } else {
            "https://$host:$port"
        }
        return if (normalized.length <= MAX_ORIGIN_LENGTH) normalized else null
    }

    fun isSameOrigin(url: String?, pinnedOrigin: String?): Boolean {
        val expected = normalizeHttpsOrigin(pinnedOrigin) ?: return false
        val actual = extractOrigin(url) ?: return false
        return actual == expected
    }

    fun extractOrigin(url: String?): String? {
        val raw = url?.trim() ?: return null
        val schemeSep = raw.indexOf("://")
        if (schemeSep <= 0) return null
        val authorityStart = schemeSep + 3
        var authorityEnd = raw.length
        for (idx in authorityStart until raw.length) {
            val ch = raw[idx]
            if (ch == '/' || ch == '?' || ch == '#') {
                authorityEnd = idx
                break
            }
        }
        val originPart = raw.substring(0, authorityEnd)
        val uri = try {
            URI(originPart)
        } catch (_: Exception) {
            return null
        }
        if (!uri.userInfo.isNullOrEmpty()) return null
        val scheme = uri.scheme?.lowercase() ?: return null
        if (scheme != "https") return null
        val host = uri.host?.lowercase() ?: return null
        val port = uri.port
        if (port == 0 || port > 65535) return null
        return if (port == -1 || port == 443) {
            "https://$host"
        } else {
            "https://$host:$port"
        }
    }

    fun getOrigin(context: Context): String? {
        val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        val saved = normalizeHttpsOrigin(prefs.getString(KEY_SERVER_ORIGIN, null))
        if (saved != null) return saved
        val embedded = ApkConfigReader.readPreconfiguredOrigin(context) ?: return null
        saveOrigin(context, embedded)
        return embedded
    }

    fun saveOrigin(context: Context, origin: String): String? {
        val normalized = normalizeHttpsOrigin(origin) ?: return null
        context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            .edit()
            .putString(KEY_SERVER_ORIGIN, normalized)
            .apply()
        return normalized
    }

    fun clearOrigin(context: Context) {
        context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            .edit()
            .remove(KEY_SERVER_ORIGIN)
            .apply()
    }
}
