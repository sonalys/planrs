package app.planrs.android

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.provider.Settings
import android.webkit.CookieManager
import androidx.core.content.FileProvider
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.File
import java.io.FileOutputStream
import java.security.MessageDigest
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

object ApkUpdateManager {
    private const val UPDATES_DIR = "updates"
    private const val PREFS_NAME = "planrs_apk_updater"
    private const val KEY_PENDING_PATH = "pending_apk_path"
    private const val KEY_PENDING_VERSION = "pending_apk_version"

    private val inFlight = AtomicBoolean(false)
    private val httpClient = OkHttpClient.Builder()
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(60, TimeUnit.SECONDS)
        .followRedirects(false)
        .build()

    fun downloadAndInstall(
        context: Context,
        activity: Activity?,
        downloadUrl: String,
        versionCode: Int,
        expectedSha256: String,
        expectedSize: Long,
        onProgress: (status: String, percent: Int?, message: String?) -> Unit
    ) {
        if (!inFlight.compareAndSet(false, true)) return
        val updatesDir = File(context.cacheDir, UPDATES_DIR).apply { mkdirs() }
        val partFile = File(updatesDir, "planrs-$versionCode.apk.part")
        val finalFile = File(updatesDir, "planrs-$versionCode.apk")
        try {
            onProgress("downloading", 0, null)
            val origin = ServerOriginStore.extractOrigin(downloadUrl)
            val cookie = origin?.let {
                try {
                    CookieManager.getInstance().getCookie(it)
                } catch (_: Exception) {
                    null
                }
            }
            val requestBuilder = Request.Builder()
                .url(downloadUrl)
                .get()
            if (!origin.isNullOrBlank()) {
                requestBuilder.header("Origin", origin)
                requestBuilder.header("Referer", "$origin/")
            }
            if (!cookie.isNullOrBlank()) {
                requestBuilder.header("Cookie", cookie)
            }
            val digest = MessageDigest.getInstance("SHA-256")
            httpClient.newCall(requestBuilder.build()).execute().use { response ->
                if (!response.isSuccessful) {
                    onProgress("error", null, "Download failed (HTTP ${response.code}).")
                    return
                }
                val body = response.body
                val totalBytes = body.contentLength().takeIf { it > 0L } ?: expectedSize
                var downloaded = 0L
                var lastPercent = -1
                FileOutputStream(partFile).use { output ->
                    body.byteStream().use { input ->
                        val buffer = ByteArray(64 * 1024)
                        while (true) {
                            val read = input.read(buffer)
                            if (read <= 0) break
                            output.write(buffer, 0, read)
                            digest.update(buffer, 0, read)
                            downloaded += read
                            if (totalBytes > 0L) {
                                val pct = ((downloaded * 100L) / totalBytes).toInt().coerceIn(0, 100)
                                if (pct != lastPercent) {
                                    lastPercent = pct
                                    onProgress("downloading", pct, null)
                                }
                            }
                        }
                    }
                }
                if (downloaded == 0L) {
                    partFile.delete()
                    onProgress("error", null, "Server returned an empty APK response.")
                    return
                }
                if (expectedSize > 0L && downloaded != expectedSize) {
                    partFile.delete()
                    onProgress("error", null, "Downloaded APK size did not match server metadata.")
                    return
                }
            }

            onProgress("verifying", 100, null)
            val actualSha = digest.digest().joinToString("") { "%02x".format(it) }
            if (!actualSha.equals(expectedSha256.trim(), ignoreCase = true)) {
                partFile.delete()
                onProgress("error", null, "Downloaded APK failed SHA-256 verification.")
                return
            }

            if (finalFile.exists()) finalFile.delete()
            if (!partFile.renameTo(finalFile)) {
                partFile.copyTo(finalFile, overwrite = true)
                partFile.delete()
            }

            launchInstallerOrRequestPermission(context, activity, finalFile, versionCode, onProgress)
        } catch (error: Exception) {
            partFile.delete()
            onProgress("error", null, error.message ?: "Failed to download APK update.")
        } finally {
            inFlight.set(false)
        }
    }

    fun resumePendingInstallIfPermitted(activity: Activity) {
        val prefs = activity.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        val path = prefs.getString(KEY_PENDING_PATH, null) ?: return
        val pendingVersion = prefs.getInt(KEY_PENDING_VERSION, 0)
        if (pendingVersion <= BuildConfig.VERSION_CODE) {
            clearPendingInstall(activity)
            return
        }
        val file = File(path)
        if (!file.isFile) {
            clearPendingInstall(activity)
            return
        }
        if (!activity.packageManager.canRequestPackageInstalls()) return
        clearPendingInstall(activity)
        launchPackageInstaller(activity, file)
    }

    fun cleanupOldUpdates(context: Context) {
        val updatesDir = File(context.cacheDir, UPDATES_DIR)
        if (!updatesDir.isDirectory) return
        val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        val pendingPath = prefs.getString(KEY_PENDING_PATH, null)
        val pendingVersion = prefs.getInt(KEY_PENDING_VERSION, 0)
        if (pendingVersion <= BuildConfig.VERSION_CODE) {
            clearPendingInstall(context)
        }
        updatesDir.listFiles()?.forEach { file ->
            if (file.absolutePath != pendingPath || pendingVersion <= BuildConfig.VERSION_CODE) {
                file.delete()
            }
        }
    }

    private fun launchInstallerOrRequestPermission(
        context: Context,
        activity: Activity?,
        apkFile: File,
        versionCode: Int,
        onProgress: (status: String, percent: Int?, message: String?) -> Unit
    ) {
        if (!context.packageManager.canRequestPackageInstalls()) {
            context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                .edit()
                .putString(KEY_PENDING_PATH, apkFile.absolutePath)
                .putInt(KEY_PENDING_VERSION, versionCode)
                .apply()
            onProgress("permission_required", 100, null)
            val intent = Intent(
                Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                Uri.parse("package:${context.packageName}")
            ).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            (activity ?: context).startActivity(intent)
            return
        }
        onProgress("installing", 100, null)
        launchPackageInstaller(activity ?: context, apkFile)
    }

    private fun launchPackageInstaller(context: Context, apkFile: File) {
        val uri = FileProvider.getUriForFile(
            context,
            "${BuildConfig.APPLICATION_ID}.fileprovider",
            apkFile
        )
        val intent = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(uri, "application/vnd.android.package-archive")
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        context.startActivity(intent)
    }

    private fun clearPendingInstall(context: Context) {
        context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            .edit()
            .remove(KEY_PENDING_PATH)
            .remove(KEY_PENDING_VERSION)
            .apply()
    }
}
