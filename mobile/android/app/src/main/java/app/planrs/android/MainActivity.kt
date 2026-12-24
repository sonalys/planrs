package app.planrs.android

import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Color
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge
import androidx.browser.customtabs.CustomTabsIntent
import androidx.core.graphics.Insets
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import com.getcapacitor.Bridge
import com.getcapacitor.BridgeActivity
import com.getcapacitor.BridgeWebViewClient
import com.getcapacitor.CapConfig
import app.planrs.android.push.NotificationHelper
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import org.json.JSONObject

class MainActivity : BridgeActivity() {
    private var activeServerOrigin: String? = null
    private var needsServerSetup: Boolean = false
    private var planrsWebViewClient: PlanrsWebViewClient? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        val origin = ServerOriginStore.getOrigin(this)
        if (origin == null) {
            needsServerSetup = true
            super.onCreate(savedInstanceState)
            val pendingShare = intent?.takeIf { IncomingShareStore.isShareIntent(it) }?.let { Intent(it) }
            if (pendingShare != null) {
                clearShareIntent(intent)
                CoroutineScope(Dispatchers.IO).launch {
                    IncomingShareStore.stageIntent(this@MainActivity, pendingShare)
                    runOnUiThread {
                        if (!isDestroyed && !isFinishing) {
                            launchServerSetup(null)
                        }
                    }
                }
            } else {
                launchServerSetup(null)
            }
            return
        }
        activeServerOrigin = origin
        registerPlugin(PlanrsBridgePlugin::class.java)
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()

        NotificationHelper.ensureChannels(this)
        ApkUpdateManager.cleanupOldUpdates(this)
        CoroutineScope(Dispatchers.IO).launch {
            IncomingShareStore.cleanupStale(applicationContext)
        }
        configureWebView(origin)
        configureInsets()
        configureBackNavigation()
        handleIncomingIntent(intent)
    }

    override fun load() {
        if (needsServerSetup) return
        val origin = activeServerOrigin ?: return
        val host = Uri.parse(origin).host ?: ""
        preconfigureWebViewForBoot()
        this.config = CapConfig.Builder(this)
            .setServerUrl(origin)
            .setAllowNavigation(arrayOf(host))
            .setAndroidScheme("https")
            .setAllowMixedContent(false)
            .setResolveServiceWorkerRequests(true)
            .setErrorPath("index.html")
            .setPluginsConfiguration(buildPluginsConfiguration())
            .create()
        super.load()
        installWebViewClient(origin)
    }

    override fun onResume() {
        super.onResume()
        if (!needsServerSetup) {
            ApkUpdateManager.resumePendingInstallIfPermitted(this)
        }
    }

    override fun onPause() {
        super.onPause()
        try {
            CookieManager.getInstance().flush()
        } catch (_: Exception) {
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleIncomingIntent(intent)
    }

    fun getPinnedServerOrigin(): String? = activeServerOrigin

    fun applySystemBarAppearance(hexColor: String, isDark: Boolean) {
        runOnUiThread {
            val parsed = try {
                Color.parseColor(hexColor)
            } catch (_: Exception) {
                return@runOnUiThread
            }
            @Suppress("DEPRECATION")
            window.statusBarColor = parsed
            @Suppress("DEPRECATION")
            window.navigationBarColor = parsed
            window.decorView.setBackgroundColor(parsed)
            findViewById<android.view.View>(android.R.id.content)?.setBackgroundColor(parsed)
            val controller = WindowCompat.getInsetsController(window, window.decorView)
            controller.isAppearanceLightStatusBars = !isDark
            controller.isAppearanceLightNavigationBars = !isDark
        }
    }

    fun launchServerSetup(prefillOrigin: String?) {
        val setup = Intent(this, ServerSetupActivity::class.java).apply {
            if (!prefillOrigin.isNullOrBlank()) {
                putExtra(ServerSetupActivity.EXTRA_INITIAL_ORIGIN, prefillOrigin)
            }
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK
        }
        startActivity(setup)
        finish()
    }

    fun reloadPinnedServer() {
        val origin = activeServerOrigin ?: return
        runOnUiThread {
            planrsWebViewClient?.resetCacheFallback()
            bridge?.webView?.let { webView ->
                webView.settings.cacheMode = initialCacheMode(this)
                webView.loadUrl(origin)
            }
        }
    }

    fun openServerSwitcherFromFallback() {
        val previous = activeServerOrigin
        val appContext = applicationContext
        CoroutineScope(Dispatchers.IO).launch {
            PlanrsBridgePlugin.clearAllNativeState(appContext, wipeCookies = true)
            ServerOriginStore.clearOrigin(appContext)
            runOnUiThread {
                launchServerSetup(previous)
            }
        }
    }

    private fun preconfigureWebViewForBoot() {
        val webView = findViewById<WebView>(com.getcapacitor.android.R.id.webview) ?: return
        webView.settings.apply {
            domStorageEnabled = true
            javaScriptEnabled = true
            mediaPlaybackRequiresUserGesture = false
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            cacheMode = initialCacheMode(this@MainActivity)
        }
    }

    private fun installWebViewClient(origin: String) {
        val currentBridge = bridge ?: return
        val client = PlanrsWebViewClient(currentBridge, origin, this)
        planrsWebViewClient = client
        currentBridge.setWebViewClient(client)
    }

    private fun configureWebView(origin: String) {
        val currentBridge = bridge ?: return
        val webView = currentBridge.webView ?: return
        webView.settings.apply {
            domStorageEnabled = true
            javaScriptEnabled = true
            mediaPlaybackRequiresUserGesture = false
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
        }
        CookieManager.getInstance().setAcceptCookie(true)
        CookieManager.getInstance().setAcceptThirdPartyCookies(webView, false)
        ViewCompat.setOnApplyWindowInsetsListener(webView, null)
        (webView.layoutParams as? ViewGroup.MarginLayoutParams)?.let { params ->
            params.setMargins(0, 0, 0, 0)
            webView.layoutParams = params
        }
        if (planrsWebViewClient == null) {
            installWebViewClient(origin)
        }
    }

    private fun configureInsets() {
        val root = findViewById<android.view.View>(android.R.id.content) ?: return
        val decor = window.decorView
        decor.setPadding(0, 0, 0, 0)
        val rootLocation = IntArray(2)
        ViewCompat.setOnApplyWindowInsetsListener(root) { view, insets ->
            val bars = insets.getInsets(
                WindowInsetsCompat.Type.systemBars() or
                    WindowInsetsCompat.Type.displayCutout() or
                    WindowInsetsCompat.Type.ime()
            )
            view.getLocationInWindow(rootLocation)
            val padding = computeContentPadding(
                insetLeft = bars.left,
                insetTop = bars.top,
                insetRight = bars.right,
                insetBottom = bars.bottom,
                decorWidth = decor.width,
                decorHeight = decor.height,
                rootLeft = rootLocation[0],
                rootTop = rootLocation[1],
                rootWidth = view.width,
                rootHeight = view.height
            )
            if (
                view.paddingLeft != padding.left ||
                view.paddingTop != padding.top ||
                view.paddingRight != padding.right ||
                view.paddingBottom != padding.bottom
            ) {
                view.setPadding(padding.left, padding.top, padding.right, padding.bottom)
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                WindowInsetsCompat.Builder(insets)
                    .setInsets(
                        WindowInsetsCompat.Type.systemBars() or
                            WindowInsetsCompat.Type.displayCutout() or
                            WindowInsetsCompat.Type.ime(),
                        Insets.NONE
                    )
                    .setVisible(WindowInsetsCompat.Type.ime(), false)
                    .build()
            } else {
                WindowInsetsCompat.CONSUMED
            }
        }
        ViewCompat.requestApplyInsets(root)
    }

    private fun configureBackNavigation() {
        onBackPressedDispatcher.addCallback(
            this,
            object : OnBackPressedCallback(true) {
                override fun handleOnBackPressed() {
                    val webView = bridge?.webView
                    if (webView != null && webView.canGoBack()) {
                        webView.goBack()
                    } else {
                        isEnabled = false
                        onBackPressedDispatcher.onBackPressed()
                        isEnabled = true
                    }
                }
            }
        )
    }

    private fun clearShareIntent(target: Intent?) {
        if (target == null) return
        target.action = null
        target.type = null
        target.removeExtra(Intent.EXTRA_STREAM)
        target.removeExtra(Intent.EXTRA_TEXT)
        target.clipData = null
    }

    private fun handleIncomingIntent(incoming: Intent?) {
        if (incoming == null) return
        if (IncomingShareStore.isShareIntent(incoming)) {
            val shareCopy = Intent(incoming)
            clearShareIntent(incoming)
            CoroutineScope(Dispatchers.IO).launch {
                val staged = IncomingShareStore.stageIntent(this@MainActivity, shareCopy)
                if (staged != null) {
                    PlanrsBridgePlugin.deliverIncomingShare(staged)
                }
            }
            return
        }
        val data = incoming.data
        if (data != null && "planrs".equals(data.scheme, ignoreCase = true) && "auth".equals(data.host, ignoreCase = true)) {
            val code = data.getQueryParameter("code")
            val ssoError = data.getQueryParameter("sso_error")
            val returnRoute = data.getQueryParameter("return") ?: "#/"
            PlanrsBridgePlugin.deliverOidcCallback(this, code, ssoError, returnRoute)
            incoming.data = null
            return
        }

        val route = incoming.getStringExtra(EXTRA_ROUTE)
            ?: data
                ?.takeIf { "planrs".equals(it.scheme, ignoreCase = true) && "open".equals(it.host, ignoreCase = true) }
                ?.getQueryParameter("route")
        if (!route.isNullOrBlank()) {
            val notifId = incoming.getStringExtra(EXTRA_NOTIFICATION_ID)
            val notifTag = incoming.getStringExtra(EXTRA_NOTIFICATION_TAG)
                ?: data
                    ?.takeIf { "planrs".equals(it.scheme, ignoreCase = true) && "open".equals(it.host, ignoreCase = true) }
                    ?.getQueryParameter("tag")
            val fromNotification = incoming.getBooleanExtra(EXTRA_FROM_NOTIFICATION, false)
            if (fromNotification) {
                NotificationHelper.markReadInBackground(
                    context = this,
                    id = notifId,
                    tag = notifTag,
                    kind = incoming.getStringExtra(EXTRA_NOTIFICATION_KIND),
                    title = incoming.getStringExtra(EXTRA_NOTIFICATION_TITLE),
                    body = incoming.getStringExtra(EXTRA_NOTIFICATION_BODY),
                    documentId = incoming.getStringExtra(EXTRA_NOTIFICATION_DOC_ID),
                    blockId = incoming.getStringExtra(EXTRA_NOTIFICATION_BLOCK_ID),
                    createdAt = incoming.getStringExtra(EXTRA_NOTIFICATION_CREATED_AT)
                )
            }
            PlanrsBridgePlugin.deliverNotificationOpen(route, notifId, notifTag)
            incoming.removeExtra(EXTRA_ROUTE)
            if (data != null && "planrs".equals(data.scheme, ignoreCase = true) && "open".equals(data.host, ignoreCase = true)) {
                incoming.data = null
            }
        }
    }

    data class InsetPadding(
        val left: Int,
        val top: Int,
        val right: Int,
        val bottom: Int
    )

    companion object {
        const val ACTION_OPEN_ROUTE = "app.planrs.android.OPEN_ROUTE"
        const val EXTRA_ROUTE = "planrs_route"
        const val EXTRA_FROM_NOTIFICATION = "planrs_from_notification"
        const val EXTRA_NOTIFICATION_ID = "planrs_notification_id"
        const val EXTRA_NOTIFICATION_TAG = "planrs_notification_tag"
        const val EXTRA_NOTIFICATION_KIND = "planrs_notification_kind"
        const val EXTRA_NOTIFICATION_TITLE = "planrs_notification_title"
        const val EXTRA_NOTIFICATION_BODY = "planrs_notification_body"
        const val EXTRA_NOTIFICATION_DOC_ID = "planrs_notification_doc_id"
        const val EXTRA_NOTIFICATION_BLOCK_ID = "planrs_notification_block_id"
        const val EXTRA_NOTIFICATION_CREATED_AT = "planrs_notification_created_at"

        fun buildPluginsConfiguration(): JSONObject {
            return JSONObject().put(
                "SystemBars",
                JSONObject().put("disabled", true)
            )
        }

        fun computeContentPadding(
            insetLeft: Int,
            insetTop: Int,
            insetRight: Int,
            insetBottom: Int,
            decorWidth: Int,
            decorHeight: Int,
            rootLeft: Int,
            rootTop: Int,
            rootWidth: Int,
            rootHeight: Int
        ): InsetPadding {
            if (decorWidth <= 0 || decorHeight <= 0 || rootWidth <= 0 || rootHeight <= 0) {
                return InsetPadding(
                    left = maxOf(0, insetLeft),
                    top = maxOf(0, insetTop),
                    right = maxOf(0, insetRight),
                    bottom = maxOf(0, insetBottom)
                )
            }
            val coveredLeft = maxOf(0, rootLeft)
            val coveredTop = maxOf(0, rootTop)
            val coveredRight = maxOf(0, decorWidth - (rootLeft + rootWidth))
            val coveredBottom = maxOf(0, decorHeight - (rootTop + rootHeight))
            return InsetPadding(
                left = maxOf(0, insetLeft - coveredLeft),
                top = maxOf(0, insetTop - coveredTop),
                right = maxOf(0, insetRight - coveredRight),
                bottom = maxOf(0, insetBottom - coveredBottom)
            )
        }

        fun isNetworkConnected(context: Context): Boolean {
            return try {
                val cm = context.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
                    ?: return true
                val active = cm.activeNetwork ?: return false
                val caps = cm.getNetworkCapabilities(active) ?: return false
                caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
            } catch (_: Exception) {
                true
            }
        }

        fun initialCacheMode(context: Context): Int {
            return if (isNetworkConnected(context)) {
                WebSettings.LOAD_DEFAULT
            } else {
                WebSettings.LOAD_CACHE_ELSE_NETWORK
            }
        }
    }
}

private class PlanrsWebViewClient(
    bridge: Bridge,
    private val pinnedOrigin: String,
    private val activity: MainActivity
) : BridgeWebViewClient(bridge) {
    private var triedCacheFallback: Boolean = false
    private var lastLoadFailed: Boolean = false

    fun resetCacheFallback() {
        triedCacheFallback = false
        lastLoadFailed = false
    }

    override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
        return handleNavigation(view, request.url)
    }

    @Deprecated("Deprecated in Java")
    override fun shouldOverrideUrlLoading(view: WebView, url: String): Boolean {
        return handleNavigation(view, Uri.parse(url))
    }

    override fun onPageStarted(view: WebView, url: String?, favicon: Bitmap?) {
        if (url != null && ServerOriginStore.isSameOrigin(url, pinnedOrigin)) {
            lastLoadFailed = false
        }
        super.onPageStarted(view, url, favicon)
    }

    override fun onPageFinished(view: WebView, url: String?) {
        if (!lastLoadFailed && url != null && ServerOriginStore.isSameOrigin(url, pinnedOrigin)) {
            triedCacheFallback = false
            view.settings.cacheMode = WebSettings.LOAD_DEFAULT
        }
        super.onPageFinished(view, url)
    }

    override fun onReceivedError(
        view: WebView,
        request: WebResourceRequest,
        error: WebResourceError
    ) {
        if (request.isForMainFrame && request.url?.host != "localhost") {
            handleMainFrameLoadFailure(view)
            return
        }
        super.onReceivedError(view, request, error)
    }

    override fun onReceivedHttpError(
        view: WebView,
        request: WebResourceRequest,
        errorResponse: WebResourceResponse
    ) {
        if (request.isForMainFrame && request.url?.host == "localhost") {
            return
        }
        if (request.isForMainFrame) {
            handleMainFrameLoadFailure(view)
            return
        }
        super.onReceivedHttpError(view, request, errorResponse)
    }

    private fun handleMainFrameLoadFailure(view: WebView) {
        lastLoadFailed = true
        if (!triedCacheFallback) {
            triedCacheFallback = true
            view.settings.cacheMode = WebSettings.LOAD_CACHE_ONLY
            view.loadUrl(pinnedOrigin)
            return
        }
        triedCacheFallback = false
        view.settings.cacheMode = MainActivity.initialCacheMode(activity)
        view.loadUrl("https://localhost/index.html")
    }

    private fun handleNavigation(view: WebView, uri: Uri?): Boolean {
        if (uri == null) return false
        val scheme = uri.scheme?.lowercase() ?: return false
        if (scheme == "planrs-fallback" && view.url?.startsWith("https://localhost/") == true) {
            when (uri.host?.lowercase()) {
                "retry" -> activity.reloadPinnedServer()
                "switch-server" -> activity.openServerSwitcherFromFallback()
            }
            return true
        }
        if (scheme == "https" && (ServerOriginStore.isSameOrigin(uri.toString(), pinnedOrigin) || uri.host == "localhost")) {
            return false
        }
        if (scheme == "http" || scheme == "https") {
            try {
                CustomTabsIntent.Builder().build().launchUrl(activity, uri)
            } catch (_: Exception) {
                try {
                    activity.startActivity(Intent(Intent.ACTION_VIEW, uri))
                } catch (_: Exception) {
                }
            }
            return true
        }
        try {
            activity.startActivity(Intent(Intent.ACTION_VIEW, uri))
        } catch (_: Exception) {
        }
        return true
    }
}
