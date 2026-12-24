package app.planrs.android.push

import android.content.Context
import android.webkit.CookieManager
import app.planrs.android.PlanrsBridgePlugin
import app.planrs.android.ServerOriginStore
import com.getcapacitor.JSObject
import com.getcapacitor.PluginCall
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import org.unifiedpush.android.connector.FailedReason
import org.unifiedpush.android.connector.PushService
import org.unifiedpush.android.connector.data.PushEndpoint
import org.unifiedpush.android.connector.data.PushMessage
import java.nio.charset.StandardCharsets
import java.util.concurrent.TimeUnit

class PlanrsPushService : PushService() {
    override fun onNewEndpoint(endpoint: PushEndpoint, instance: String) {
        val pubKeySet = endpoint.pubKeySet
        if (pubKeySet == null || pubKeySet.pubKey.isBlank() || pubKeySet.auth.isBlank()) {
            failPendingCall("UnifiedPush distributor did not provide WebPush encryption keys.")
            return
        }
        PlanrsPushStore.saveEndpoint(applicationContext, endpoint.url)
        val pending = takePendingCall()
        if (pending != null) {
            val result = JSObject().apply {
                put("endpoint", endpoint.url)
                put("p256dh", pubKeySet.pubKey)
                put("auth", pubKeySet.auth)
            }
            pending.resolve(result)
            return
        }
        syncRotatedEndpointInBackground(applicationContext, endpoint.url, pubKeySet.pubKey, pubKeySet.auth)
    }

    override fun onMessage(message: PushMessage, instance: String) {
        val text = String(message.content, StandardCharsets.UTF_8).trim()
        val payload = try {
            JSONObject(text)
        } catch (_: Exception) {
            JSONObject().apply {
                put("title", "planrs")
                put("body", text.ifEmpty { "You have a new notification." })
                put("tag", "planrs:${System.currentTimeMillis()}")
                put("url", "/#/notifications")
                put("kind", "automation")
            }
        }
        val title = payload.optString("title", "planrs").ifBlank { "planrs" }
        val body = payload.optString("body", "")
        val tag = payload.optString("tag", "planrs:${System.currentTimeMillis()}")
        val url = payload.optString("url", "/#/notifications")
        val id = payload.optString("id", "").takeIf { it.isNotBlank() && it != "null" }
        val kind = payload.optString("kind", "automation").takeIf { it.isNotBlank() }
        val documentId = payload.optString("document_id", "").takeIf { it.isNotBlank() && it != "null" }
        val blockId = payload.optString("block_id", "").takeIf { it.isNotBlank() && it != "null" }
        val occurrenceKey = payload.optString("occurrence_key", "").takeIf { it.isNotBlank() && it != "null" }
        val createdAt = payload.optString("created_at", "").takeIf { it.isNotBlank() && it != "null" }
        val forceShow = payload.optBoolean("force_show", false)

        NotificationHelper.showNotification(
            context = applicationContext,
            title = title,
            body = body,
            tag = tag,
            url = url,
            id = id,
            kind = kind,
            documentId = documentId,
            blockId = blockId,
            createdAt = createdAt,
            forceShow = forceShow,
            occurrenceKey = occurrenceKey
        )
        if (kind != "test") {
            PlanrsBridgePlugin.deliverPushReceived(tag)
        }
    }

    override fun onRegistrationFailed(reason: FailedReason, instance: String) {
        val message = when (reason) {
            FailedReason.VAPID_REQUIRED -> "UnifiedPush distributor requires a valid VAPID key."
            FailedReason.NETWORK -> "Network error while registering UnifiedPush notifications."
            FailedReason.ACTION_REQUIRED -> "Open your UnifiedPush distributor app to complete setup."
            else -> "Could not register push notifications (${reason.name})."
        }
        failPendingCall(message)
    }

    override fun onUnregistered(instance: String) {
        PlanrsPushStore.clearSubscription(applicationContext)
    }

    companion object {
        private val callLock = Any()
        private var pendingCall: PluginCall? = null

        private val httpClient = OkHttpClient.Builder()
            .connectTimeout(8, TimeUnit.SECONDS)
            .readTimeout(8, TimeUnit.SECONDS)
            .build()

        fun registerPendingCall(call: PluginCall) {
            synchronized(callLock) {
                pendingCall?.reject("Superseded by a newer push registration request.")
                pendingCall = call
            }
        }

        private fun takePendingCall(): PluginCall? {
            return synchronized(callLock) {
                val current = pendingCall
                pendingCall = null
                current
            }
        }

        private fun failPendingCall(message: String) {
            takePendingCall()?.reject(message)
        }

        private fun syncRotatedEndpointInBackground(
            context: Context,
            endpoint: String,
            p256dh: String,
            auth: String
        ) {
            val origin = ServerOriginStore.getOrigin(context) ?: return
            val cookie = try {
                CookieManager.getInstance().getCookie(origin)
            } catch (_: Exception) {
                null
            } ?: return
            CoroutineScope(Dispatchers.IO).launch {
                try {
                    val body = JSONObject().apply {
                        put("endpoint", endpoint)
                        put("p256dh", p256dh)
                        put("auth", auth)
                    }
                    val request = Request.Builder()
                        .url("$origin/api/push/subscriptions")
                        .header("Cookie", cookie)
                        .post(body.toString().toRequestBody("application/json".toMediaType()))
                        .build()
                    httpClient.newCall(request).execute().close()
                } catch (_: Exception) {
                }
            }
        }
    }
}
