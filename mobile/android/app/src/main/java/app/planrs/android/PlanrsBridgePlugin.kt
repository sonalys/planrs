package app.planrs.android

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.util.Base64
import android.webkit.CookieManager
import android.webkit.WebStorage
import androidx.browser.customtabs.CustomTabsIntent
import androidx.core.content.ContextCompat
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.PermissionState
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import com.getcapacitor.annotation.Permission
import com.getcapacitor.annotation.PermissionCallback
import app.planrs.android.push.NotificationHelper
import app.planrs.android.push.PlanrsPushService
import app.planrs.android.push.PlanrsPushStore
import app.planrs.android.push.RecurringCheckWorker
import app.planrs.android.widget.WidgetSnapshotStore
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONObject
import org.unifiedpush.android.connector.UnifiedPush
import java.security.MessageDigest
import java.security.SecureRandom

@CapacitorPlugin(
    name = "PlanrsAndroid",
    permissions = [
        Permission(
            alias = "notifications",
            strings = [Manifest.permission.POST_NOTIFICATIONS]
        )
    ]
)
class PlanrsBridgePlugin : Plugin() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    override fun load() {
        super.load()
        activeInstance = this
    }

    override fun handleOnDestroy() {
        if (activeInstance === this) {
            activeInstance = null
        }
        scope.cancel()
        super.handleOnDestroy()
    }

    private fun currentPinnedOrigin(): String? {
        return (activity as? MainActivity)?.getPinnedServerOrigin()
            ?: ServerOriginStore.getOrigin(context)
    }

    private fun withPinnedOrigin(
        call: PluginCall,
        allowFallback: Boolean = false,
        block: () -> Unit
    ) {
        val currentBridge = bridge
        if (currentBridge == null) {
            call.reject("Bridge is not ready.")
            return
        }
        val pinned = currentPinnedOrigin()
        currentBridge.executeOnMainThread {
            val currentUrl = currentBridge.webView?.url
            val allowed = ServerOriginStore.isSameOrigin(currentUrl, pinned) ||
                (allowFallback && currentUrl != null && currentUrl.startsWith("https://localhost/"))
            if (!allowed) {
                call.reject("Bridge call rejected for unpinned origin.")
                return@executeOnMainThread
            }
            currentBridge.execute {
                try {
                    block()
                } catch (error: Exception) {
                    call.reject(error.message ?: "Bridge call failed.")
                }
            }
        }
    }

    @PluginMethod
    fun getCapabilities(call: PluginCall) {
        withPinnedOrigin(call) {
            val origin = currentPinnedOrigin().orEmpty()
            val result = JSObject().apply {
                put("bridgeVersion", 1)
                put("versionCode", BuildConfig.VERSION_CODE)
                put("versionName", BuildConfig.VERSION_NAME)
                put("serverOrigin", origin)
                put("unifiedPush", true)
                put("workManager", true)
                put("widgets", true)
                put("oidcCustomTab", true)
                put("apkUpdater", true)
                put("shareTarget", true)
            }
            call.resolve(result)
        }
    }

    @PluginMethod
    fun retryServer(call: PluginCall) {
        withPinnedOrigin(call, allowFallback = true) {
            (activity as? MainActivity)?.reloadPinnedServer()
            call.resolve()
        }
    }

    @PluginMethod
    fun openServerSwitcher(call: PluginCall) {
        withPinnedOrigin(call, allowFallback = true) {
            val previous = currentPinnedOrigin()
            scope.launch {
                clearAllNativeState(context, wipeCookies = true)
                ServerOriginStore.clearOrigin(context)
                activity?.runOnUiThread {
                    (activity as? MainActivity)?.launchServerSetup(previous)
                }
                call.resolve()
            }
        }
    }

    @PluginMethod
    fun setSystemBars(call: PluginCall) {
        withPinnedOrigin(call) {
            val color = call.getString("color")
            if (color == null) {
                call.resolve()
                return@withPinnedOrigin
            }
            val isDark = call.getBoolean("isDark", false) ?: false
            (activity as? MainActivity)?.applySystemBarAppearance(color, isDark)
            call.resolve()
        }
    }

    @PluginMethod
    fun clearSessionData(call: PluginCall) {
        withPinnedOrigin(call) {
            val forgetDevice = call.getBoolean("forgetDevice", false) ?: false
            scope.launch {
                clearAllNativeState(context, wipeCookies = forgetDevice)
                call.resolve()
            }
        }
    }

    @PluginMethod
    fun startOidcLogin(call: PluginCall) {
        withPinnedOrigin(call) {
            val origin = currentPinnedOrigin()
            if (origin == null) {
                call.reject("Server origin is not configured.")
                return@withPinnedOrigin
            }
            val rawReturn = call.getString("returnRoute")?.trim().orEmpty()
            val returnRoute = if (rawReturn.startsWith("#/")) rawReturn else "#/"
            val verifier = generatePkceVerifier()
            val challenge = sha256Base64Url(verifier)
            savePendingOidcVerifier(context, verifier)

            val loginUri = Uri.parse("$origin/api/auth/oidc/login")
                .buildUpon()
                .appendQueryParameter("client", "android")
                .appendQueryParameter("challenge", challenge)
                .appendQueryParameter("return", returnRoute)
                .build()

            val currentActivity = activity
            if (currentActivity == null) {
                call.reject("Activity is unavailable.")
                return@withPinnedOrigin
            }
            currentActivity.runOnUiThread {
                try {
                    CustomTabsIntent.Builder().build().launchUrl(currentActivity, loginUri)
                    call.resolve()
                } catch (error: Exception) {
                    call.reject(error.message ?: "Could not open single sign-on browser tab.")
                }
            }
        }
    }

    @PluginMethod
    fun consumePendingOidcCallback(call: PluginCall) {
        withPinnedOrigin(call) {
            val pending = synchronized(pendingLock) {
                val value = pendingOidcCallback
                pendingOidcCallback = null
                value
            }
            call.resolve(pending ?: JSObject())
        }
    }

    @PluginMethod
    fun getPushStatus(call: PluginCall) {
        withPinnedOrigin(call) {
            val permission = currentNotificationPermission(context)
            val endpoint = PlanrsPushStore.getEndpoint(context)
            val distributors = UnifiedPush.getDistributors(context)
            val result = JSObject().apply {
                put("permission", permission)
                put("subscribed", !endpoint.isNullOrBlank() && permission == "granted")
                put("endpoint", endpoint)
                put("distributorAvailable", distributors.isNotEmpty())
            }
            call.resolve(result)
        }
    }

    @PluginMethod
    fun requestNotificationPermission(call: PluginCall) {
        withPinnedOrigin(call) {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
                call.resolve(JSObject().put("permission", "granted"))
                return@withPinnedOrigin
            }
            val current = currentNotificationPermission(context)
            if (current == "granted") {
                call.resolve(JSObject().put("permission", "granted"))
                return@withPinnedOrigin
            }
            val currentActivity = activity
            if (currentActivity == null) {
                call.resolve(JSObject().put("permission", "denied"))
                return@withPinnedOrigin
            }
            currentActivity.runOnUiThread {
                requestPermissionForAlias("notifications", call, "notificationsPermissionCallback")
            }
        }
    }

    @PermissionCallback
    private fun notificationsPermissionCallback(call: PluginCall) {
        val state = getPermissionState("notifications")
        val mapped = when (state) {
            PermissionState.GRANTED -> "granted"
            PermissionState.DENIED -> "denied"
            else -> "default"
        }
        call.resolve(JSObject().put("permission", mapped))
    }

    @PluginMethod
    fun registerUnifiedPush(call: PluginCall) {
        withPinnedOrigin(call) {
            val vapidKey = call.getString("vapidPublicKey")?.trim().orEmpty()
            if (vapidKey.isEmpty()) {
                call.reject("Missing VAPID public key.")
                return@withPinnedOrigin
            }
            val distributors = UnifiedPush.getDistributors(context)
            if (distributors.isEmpty()) {
                call.reject("No UnifiedPush distributor is installed. Install ntfy or Sunup to enable instant push notifications.")
                return@withPinnedOrigin
            }
            PlanrsPushStore.saveVapidKey(context, vapidKey)
            val chosen = UnifiedPush.getSavedDistributor(context) ?: distributors.first()
            UnifiedPush.saveDistributor(context, chosen)
            PlanrsPushService.registerPendingCall(call)
            UnifiedPush.register(
                context = context,
                instance = PlanrsPushStore.PUSH_INSTANCE,
                messageForDistributor = "planrs notifications",
                vapid = vapidKey
            )
        }
    }

    @PluginMethod
    fun unregisterUnifiedPush(call: PluginCall) {
        withPinnedOrigin(call) {
            val previousEndpoint = PlanrsPushStore.getEndpoint(context)
            try {
                UnifiedPush.unregister(context, PlanrsPushStore.PUSH_INSTANCE)
            } catch (_: Exception) {
            }
            PlanrsPushStore.clearSubscription(context)
            val result = JSObject().apply {
                put("endpoint", previousEndpoint)
            }
            call.resolve(result)
        }
    }

    @PluginMethod
    fun showNotification(call: PluginCall) {
        withPinnedOrigin(call) {
            val title = call.getString("title")?.trim().orEmpty().ifEmpty { "planrs" }
            val body = call.getString("body")?.trim().orEmpty()
            val tag = call.getString("tag")?.trim().orEmpty().ifEmpty { "planrs:${System.currentTimeMillis()}" }
            val url = call.getString("url")?.trim().orEmpty().ifEmpty { "/#/notifications" }
            val shown = NotificationHelper.showNotification(
                context = context,
                title = title,
                body = body,
                tag = tag,
                url = url,
                id = call.getString("id"),
                kind = call.getString("kind"),
                documentId = call.getString("documentId"),
                blockId = call.getString("blockId"),
                createdAt = call.getString("createdAt"),
                forceShow = false,
                occurrenceKey = call.getString("occurrenceKey")
            )
            call.resolve(JSObject().put("shown", shown))
        }
    }

    @PluginMethod
    fun dismissNotifications(call: PluginCall) {
        withPinnedOrigin(call) {
            val all = call.getBoolean("all", false) ?: false
            if (all) {
                NotificationHelper.dismissAll(context)
            } else {
                val tags = call.getArray("tags")
                if (tags != null) {
                    for (i in 0 until tags.length()) {
                        val tag = tags.optString(i, "")
                        if (tag.isNotBlank()) NotificationHelper.dismissByTag(context, tag)
                    }
                }
            }
            call.resolve()
        }
    }

    @PluginMethod
    fun syncRecurringSchedule(call: PluginCall) {
        withPinnedOrigin(call) {
            val scheduleObj = call.getObject("schedule")
            try {
                CookieManager.getInstance().flush()
            } catch (_: Exception) {
            }
            if (scheduleObj == null) {
                PlanrsPushStore.saveRecurringSchedule(context, null)
            } else {
                val incomingUpdatedAt = scheduleObj.optLong("updatedAt", 0L)
                val existing = PlanrsPushStore.readRecurringSchedule(context)
                if (existing == null || incomingUpdatedAt <= 0L || incomingUpdatedAt >= existing.updatedAt) {
                    PlanrsPushStore.saveRecurringSchedule(context, scheduleObj.toString())
                }
            }
            RecurringCheckWorker.scheduleFromStored(context)
            call.resolve()
        }
    }

    @PluginMethod
    fun consumePendingNotificationOpen(call: PluginCall) {
        withPinnedOrigin(call) {
            val pending = synchronized(pendingLock) {
                val value = pendingNotificationOpen
                pendingNotificationOpen = null
                value
            }
            call.resolve(pending ?: JSObject())
        }
    }

    @PluginMethod
    fun updateWidgetSnapshot(call: PluginCall) {
        withPinnedOrigin(call) {
            val origin = currentPinnedOrigin().orEmpty()
            val snapshotObj = call.getObject("snapshot")
            val preserveDueTasks = call.getBoolean("preserveDueTasks", false) ?: false
            scope.launch {
                if (snapshotObj == null) {
                    WidgetSnapshotStore.clear(context)
                } else {
                    try {
                        CookieManager.getInstance().flush()
                    } catch (_: Exception) {
                    }
                    val payload = JSONObject(snapshotObj.toString())
                    WidgetSnapshotStore.saveFromApp(
                        context = context,
                        origin = origin,
                        rawObj = payload,
                        preserveDueTasks = preserveDueTasks
                    )
                    RecurringCheckWorker.scheduleFromStored(context)
                    if (
                        WidgetSnapshotStore.readPendingOps(context).isNotEmpty() ||
                        PlanrsPushStore.readPendingReads(context).isNotEmpty()
                    ) {
                        RecurringCheckWorker.enqueuePendingSync(context)
                    }
                }
                WidgetSnapshotStore.refreshAllWidgets(context)
                call.resolve()
            }
        }
    }

    @PluginMethod
    fun downloadAndInstallApk(call: PluginCall) {
        withPinnedOrigin(call) {
            val origin = currentPinnedOrigin()
            if (origin == null) {
                call.reject("Server origin is not configured.")
                return@withPinnedOrigin
            }
            val versionCode = call.getInt("versionCode") ?: 0
            val versionName = call.getString("versionName")?.trim().orEmpty()
            val sha256 = call.getString("sha256")?.trim().orEmpty()
            val size = call.getInt("size")?.toLong() ?: 0L
            val downloadUrl = call.getString("downloadUrl")?.trim().orEmpty().ifEmpty { "/api/android/apk" }
            if (versionCode <= 0 || versionName.isEmpty() || sha256.length != 64) {
                call.reject("Invalid APK release metadata.")
                return@withPinnedOrigin
            }
            val fullUrl = if (downloadUrl.startsWith("/")) "$origin$downloadUrl" else "$origin/api/android/apk"
            call.resolve()
            scope.launch {
                ApkUpdateManager.downloadAndInstall(
                    context = context,
                    activity = activity,
                    downloadUrl = fullUrl,
                    versionCode = versionCode,
                    expectedSha256 = sha256,
                    expectedSize = size,
                    onProgress = { status, percent, message ->
                        emitUpdateProgress(status, percent, message)
                    }
                )
            }
        }
    }

    @PluginMethod
    fun getPendingIncomingShare(call: PluginCall) {
        withPinnedOrigin(call) {
            scope.launch {
                val batch = IncomingShareStore.getPending(context)
                val payload = if (batch != null) {
                    batchToJsObject(batch)
                } else {
                    synchronized(pendingLock) { pendingIncomingShare }
                }
                val result = JSObject().apply {
                    if (payload != null) {
                        put("share", payload)
                    } else {
                        put("share", JSONObject.NULL)
                    }
                }
                call.resolve(result)
            }
        }
    }

    @PluginMethod
    fun readIncomingSharePreview(call: PluginCall) {
        withPinnedOrigin(call) {
            val shareId = call.getString("shareId")?.trim().orEmpty()
            val itemId = call.getString("itemId")?.trim().orEmpty()
            val maxDimension = call.getInt("maxDimension") ?: 240
            if (shareId.isEmpty() || itemId.isEmpty()) {
                call.reject("Missing share item identifier.")
                return@withPinnedOrigin
            }
            scope.launch {
                val preview = IncomingShareStore.readPreview(
                    context = context,
                    shareId = shareId,
                    itemId = itemId,
                    maxDimension = maxDimension
                )
                val result = JSObject().apply {
                    if (preview != null) {
                        put("dataUrl", preview.dataUrl)
                        put("width", preview.width)
                        put("height", preview.height)
                    } else {
                        put("dataUrl", JSONObject.NULL)
                    }
                }
                call.resolve(result)
            }
        }
    }

    @PluginMethod
    fun readIncomingShareChunk(call: PluginCall) {
        withPinnedOrigin(call) {
            val shareId = call.getString("shareId")?.trim().orEmpty()
            val itemId = call.getString("itemId")?.trim().orEmpty()
            val offset = call.data.optLong("offset", 0L)
            val length = call.getInt("length") ?: IncomingShareStore.DEFAULT_CHUNK_BYTES
            if (shareId.isEmpty() || itemId.isEmpty() || offset < 0L) {
                call.reject("Invalid chunk read request.")
                return@withPinnedOrigin
            }
            scope.launch {
                val chunk = IncomingShareStore.readChunk(
                    context = context,
                    shareId = shareId,
                    itemId = itemId,
                    offset = offset,
                    length = length
                )
                if (chunk == null) {
                    call.reject("Shared file is no longer available.")
                    return@launch
                }
                val result = JSObject().apply {
                    put("base64Data", chunk.base64Data)
                    put("bytesRead", chunk.bytesRead)
                    put("totalSize", chunk.totalSize)
                    put("eof", chunk.eof)
                }
                call.resolve(result)
            }
        }
    }

    @PluginMethod
    fun clearIncomingShare(call: PluginCall) {
        withPinnedOrigin(call) {
            val shareId = call.getString("shareId")?.trim()?.takeIf { it.isNotEmpty() }
            synchronized(pendingLock) {
                if (shareId == null || pendingIncomingShare?.optString("id") == shareId) {
                    pendingIncomingShare = null
                }
            }
            scope.launch {
                IncomingShareStore.clearShare(context, shareId)
                call.resolve()
            }
        }
    }

    @PluginMethod
    fun saveDownloadedFile(call: PluginCall) {
        withPinnedOrigin(call) {
            val filename = call.getString("filename") ?: "download"
            val mimeType = call.getString("mimeType") ?: "application/octet-stream"
            val base64Data = call.getString("base64Data")
            if (base64Data.isNullOrEmpty()) {
                call.reject("Missing file content.")
                return@withPinnedOrigin
            }
            scope.launch {
                try {
                    val saved = FileDownloadHelper.saveBase64ToDownloads(
                        context = context,
                        filename = filename,
                        mimeType = mimeType,
                        base64Data = base64Data
                    )
                    call.resolve(JSObject().put("saved", saved))
                } catch (error: Exception) {
                    call.reject(error.message ?: "Could not save file.")
                }
            }
        }
    }

    private fun emitUpdateProgress(status: String, percent: Int?, message: String?) {
        val payload = JSObject().apply {
            put("status", status)
            if (percent != null) put("percent", percent)
            if (!message.isNullOrBlank()) put("message", message)
        }
        bridge?.execute {
            notifyListeners("updateProgress", payload)
        }
    }

    companion object {
        private const val OIDC_PREFS = "planrs_oidc_prefs"
        private const val KEY_VERIFIER = "pending_verifier"
        private val pendingLock = Any()

        @Volatile
        private var activeInstance: PlanrsBridgePlugin? = null
        private var pendingOidcCallback: JSObject? = null
        private var pendingNotificationOpen: JSObject? = null
        private var pendingIncomingShare: JSObject? = null

        private fun batchToJsObject(batch: IncomingShareBatch): JSObject {
            val itemsArray = JSArray()
            for (item in batch.items) {
                itemsArray.put(
                    JSObject().apply {
                        put("id", item.id)
                        put("name", item.name)
                        put("mimeType", item.mimeType)
                        put("size", item.size)
                        put("isImage", item.isImage)
                        if (!item.error.isNullOrBlank()) put("error", item.error)
                        if (item.coordinates != null) {
                            put(
                                "coordinates",
                                JSObject().apply {
                                    put("lat", item.coordinates.lat)
                                    put("lng", item.coordinates.lng)
                                }
                            )
                        }
                    }
                )
            }
            return JSObject().apply {
                put("id", batch.id)
                put("createdAtMs", batch.createdAtMs)
                put("items", itemsArray)
                put("skippedCount", batch.skippedCount)
                if (!batch.error.isNullOrBlank()) put("error", batch.error)
            }
        }

        fun deliverIncomingShare(batch: IncomingShareBatch) {
            val payload = batchToJsObject(batch)
            synchronized(pendingLock) {
                pendingIncomingShare = payload
            }
            val instance = activeInstance
            val currentBridge = instance?.bridge
            if (instance != null && currentBridge != null) {
                currentBridge.execute {
                    if (instance.hasListeners("incomingShare")) {
                        instance.notifyListeners("incomingShare", payload)
                    }
                }
            }
        }

        fun currentNotificationPermission(context: Context): String {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return "granted"
            val granted = ContextCompat.checkSelfPermission(
                context,
                Manifest.permission.POST_NOTIFICATIONS
            ) == PackageManager.PERMISSION_GRANTED
            return if (granted) "granted" else "default"
        }

        fun deliverOidcCallback(
            context: Context,
            code: String?,
            ssoError: String?,
            returnRoute: String
        ) {
            val verifier = consumePendingOidcVerifier(context)
            val payload = JSObject().apply {
                if (!code.isNullOrBlank()) put("code", code)
                if (!verifier.isNullOrBlank()) put("verifier", verifier)
                if (!ssoError.isNullOrBlank()) put("ssoError", ssoError)
                put("returnRoute", returnRoute)
            }
            val instance = activeInstance
            val currentBridge = instance?.bridge
            if (instance != null && currentBridge != null) {
                currentBridge.execute {
                    if (instance.hasListeners("oidcCallback")) {
                        instance.notifyListeners("oidcCallback", payload)
                    } else {
                        synchronized(pendingLock) {
                            pendingOidcCallback = payload
                        }
                    }
                }
            } else {
                synchronized(pendingLock) {
                    pendingOidcCallback = payload
                }
            }
        }

        fun deliverNotificationOpen(url: String, id: String?, tag: String?) {
            val payload = JSObject().apply {
                put("url", url)
                if (!id.isNullOrBlank()) put("id", id)
                if (!tag.isNullOrBlank()) put("tag", tag)
            }
            val instance = activeInstance
            val currentBridge = instance?.bridge
            if (instance != null && currentBridge != null) {
                currentBridge.execute {
                    if (instance.hasListeners("notificationOpen")) {
                        instance.notifyListeners("notificationOpen", payload)
                    } else {
                        synchronized(pendingLock) {
                            pendingNotificationOpen = payload
                        }
                    }
                }
            } else {
                synchronized(pendingLock) {
                    pendingNotificationOpen = payload
                }
            }
        }

        fun deliverPushReceived(tag: String?) {
            val payload = JSObject().apply {
                if (!tag.isNullOrBlank()) put("tag", tag)
            }
            val instance = activeInstance ?: return
            instance.bridge?.execute {
                instance.notifyListeners("pushReceived", payload)
            }
        }

        fun deliverNotificationDismissed(id: String?, tag: String?) {
            val payload = JSObject().apply {
                if (!id.isNullOrBlank()) put("id", id)
                if (!tag.isNullOrBlank()) put("tag", tag)
            }
            val instance = activeInstance ?: return
            instance.bridge?.execute {
                instance.notifyListeners("notificationDismissed", payload)
            }
        }

        suspend fun clearAllNativeState(context: Context, wipeCookies: Boolean) {
            try {
                UnifiedPush.unregister(context, PlanrsPushStore.PUSH_INSTANCE)
            } catch (_: Exception) {
            }
            PlanrsPushStore.clearAll(context)
            RecurringCheckWorker.cancelAll(context)
            NotificationHelper.dismissAll(context)
            WidgetSnapshotStore.clear(context)
            WidgetSnapshotStore.refreshAllWidgets(context)
            synchronized(pendingLock) {
                pendingIncomingShare = null
            }
            IncomingShareStore.clearAll(context)
            if (wipeCookies) {
                try {
                    CookieManager.getInstance().removeAllCookies(null)
                    CookieManager.getInstance().flush()
                } catch (_: Exception) {
                }
                try {
                    withContext(Dispatchers.Main) {
                        WebStorage.getInstance().deleteAllData()
                    }
                } catch (_: Exception) {
                }
            }
        }

        private fun generatePkceVerifier(): String {
            val bytes = ByteArray(48)
            SecureRandom().nextBytes(bytes)
            return Base64.encodeToString(bytes, Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING)
        }

        private fun sha256Base64Url(input: String): String {
            val digest = MessageDigest.getInstance("SHA-256").digest(input.toByteArray(Charsets.UTF_8))
            return Base64.encodeToString(digest, Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING)
        }

        private fun savePendingOidcVerifier(context: Context, verifier: String) {
            context.getSharedPreferences(OIDC_PREFS, Context.MODE_PRIVATE)
                .edit()
                .putString(KEY_VERIFIER, verifier)
                .apply()
        }

        private fun consumePendingOidcVerifier(context: Context): String? {
            val prefs = context.getSharedPreferences(OIDC_PREFS, Context.MODE_PRIVATE)
            val value = prefs.getString(KEY_VERIFIER, null)
            prefs.edit().remove(KEY_VERIFIER).apply()
            return value
        }
    }
}
