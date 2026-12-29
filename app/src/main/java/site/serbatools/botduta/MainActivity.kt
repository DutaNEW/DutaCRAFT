package site.serbatools.botduta

import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.view.View
import android.view.WindowManager
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat

/**
 * Pembuka aplikasi: menampilkan WebView (assets/index.html) dan memastikan
 * BotRuntimeService (foreground) berjalan. Node TIDAK lagi dijalankan dari
 * Activity di 0.4.0 — Service adalah pemiliknya agar bot tetap hidup saat
 * Activity ditutup/diganti aplikasi lain.
 */
class MainActivity : Activity() {

    private var apiToken: String = ""
    private var webView: WebView? = null

    @Suppress("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.statusBarColor = android.graphics.Color.rgb(10, 15, 25)
        window.navigationBarColor = android.graphics.Color.rgb(10, 15, 25)
        window.setSoftInputMode(
            WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE or
                WindowManager.LayoutParams.SOFT_INPUT_STATE_ALWAYS_HIDDEN
        )
        requestNotificationPermissionIfNeeded()
        apiToken = BotRuntimeService.ensureApiToken(this)

        val webView = WebView(this).apply {
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.allowFileAccess = true
            settings.allowContentAccess = false
            // vc56 hardening: halaman lokal tidak boleh membuka jendela
            // baru, membaca file lain lewat file URL, atau memuat konten
            // HTTP campuran. JS tetap aktif karena UI membutuhkannya.
            settings.javaScriptCanOpenWindowsAutomatically = false
            settings.setSupportMultipleWindows(false)
            settings.allowFileAccessFromFileURLs = false
            settings.allowUniversalAccessFromFileURLs = false
            settings.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            isFocusable = true
            isFocusableInTouchMode = true
            requestFocus(View.FOCUS_DOWN)
            webViewClient = object : WebViewClient() {
                override fun onPageFinished(view: WebView?, url: String?) {
                    super.onPageFinished(view, url)
                    // Token hanya heksadesimal dari SecureRandom, aman
                    // ditempel langsung sebagai literal string JS.
                    if (apiToken.isNotBlank() && url?.startsWith("file:///android_asset/") == true) {
                        view?.evaluateJavascript("window.__BOTDUTA_API_TOKEN__='$apiToken';", null)
                    }
                }

                override fun shouldOverrideUrlLoading(
                    view: WebView?,
                    request: WebResourceRequest?
                ): Boolean {
                    val target = request?.url ?: return false
                    return when (target.scheme?.lowercase()) {
                        "file" -> !(target.path?.startsWith("/android_asset/") == true)
                        "http", "https" -> {
                            try {
                                this@MainActivity.startActivity(Intent(Intent.ACTION_VIEW, target))
                            } catch (_: Exception) {
                            }
                            true
                        }
                        else -> true
                    }
                }
            }
            webChromeClient = WebChromeClient()
            overScrollMode = View.OVER_SCROLL_NEVER
            loadUrl("file:///android_asset/index.html")
        }
        setContentView(webView)
        this.webView = webView
        // Android 15 (targetSdk 35) menerapkan edge-to-edge secara paksa:
        // beri WebView padding sebesar system bars agar konten tidak
        // tertutup status bar / navigation bar.
        ViewCompat.setOnApplyWindowInsetsListener(webView) { view, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars())
            view.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            insets
        }
        startRuntimeService()
    }


    private fun startRuntimeService() {
        val intent = Intent(this, BotRuntimeService::class.java)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            startForegroundService(intent)
        } else {
            startService(intent)
        }
    }

    private fun requestNotificationPermissionIfNeeded() {
        if (Build.VERSION.SDK_INT >= 33 &&
            ContextCompat.checkSelfPermission(this, android.Manifest.permission.POST_NOTIFICATIONS) !=
            PackageManager.PERMISSION_GRANTED
        ) {
            ActivityCompat.requestPermissions(this, arrayOf(android.Manifest.permission.POST_NOTIFICATIONS), 3201)
        }
    }

    override fun onPause() {
        super.onPause()
        // Jeda hanya UI WebView (timer/render halaman). Service Node adalah
        // proses terpisah yang tidak terpengaruh; polling log UI lanjut
        // tertangkap otomatis saat resume lewat query `since`.
        webView?.onPause()
    }

    override fun onResume() {
        super.onResume()
        webView?.onResume()
    }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        val webView = (window.decorView.findViewById<View>(android.R.id.content) as? android.view.ViewGroup)
            ?.getChildAt(0) as? WebView
        if (webView?.canGoBack() == true) webView.goBack() else super.onBackPressed()
    }
}
