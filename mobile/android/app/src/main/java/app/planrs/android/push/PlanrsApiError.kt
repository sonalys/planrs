package app.planrs.android.push

import org.json.JSONObject

object PlanrsApiError {
    private const val FIELD_PLANRS_ERROR = "planrs_error"
    private const val FIELD_CODE = "code"

    fun parseCode(rawBody: String?): String? {
        val trimmed = rawBody?.trim().orEmpty()
        if (!trimmed.startsWith("{")) return null
        return try {
            val obj = JSONObject(trimmed)
            if (obj.optBoolean(FIELD_PLANRS_ERROR, false)) {
                obj.optString(FIELD_CODE, "").trim().takeIf { it.isNotEmpty() }
            } else {
                null
            }
        } catch (_: Exception) {
            null
        }
    }

    fun isAcknowledgedUnauthenticated(statusCode: Int, rawBody: String?): Boolean {
        if (statusCode != 401) return false
        val code = parseCode(rawBody) ?: return false
        return code == "SESSION_EXPIRED" || code == "UNAUTHENTICATED"
    }

    fun isAcknowledgedClientRejection(statusCode: Int, rawBody: String?): Boolean {
        if (statusCode != 400 && statusCode != 403 && statusCode != 404) return false
        return parseCode(rawBody) != null
    }
}
