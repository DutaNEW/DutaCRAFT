package site.serbatools.botduta

import android.app.Notification
import android.app.NotificationChannel
import android.app.ActivityManager
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.net.wifi.WifiManager
import android.os.PowerManager
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import org.json.JSONObject
import java.io.File
import java.security.SecureRandom
import java.util.zip.ZipFile

/**
 * Foreground service pemilik runtime Node.js lokal (main.js).
 *
 * Memperbaiki batasan versi 0.3.10:
 *  - Kini terdaftar di AndroidManifest.xml dan benar-benar dijalankan
 *    MainActivity (startForegroundService).
 *  - JNI startNodeWithArguments kini tersedia untuk class ini
 *    (lihat native-lib.cpp).
 *  - Folder data aplikasi (filesDir) dikirim sebagai argv[2] ke main.js
 *    sehingga profil bot & settings tersimpan di filesDir dan TIDAK ikut
 *    terhapus saat folder runtime project diekstrak ulang.
 *  - Folder botduta/data (state resume) dicadangkan & dikembalikan saat
 *    ekstraksi ulang runtime.
 *  - Partial WakeLock ditahan selama runtime hidup agar CPU tidak tidur
 *    dan koneksi bot tidak terputus oleh doze mode.
 */
class BotRuntimeService : Service() {

    companion object {
        private const val TAG = "DutaCRAFT"
        private const val CHANNEL_ID = "botduta_runtime"
        private const val NOTIFICATION_ID = 3210
        private const val WAKE_LOCK_TIMEOUT_MS = 35L * 60L * 1000L
        private const val WAKE_LOCK_RENEW_INTERVAL_MS = 30L * 60L * 1000L
        private const val HEARTBEAT_NOTIFICATION_INTERVAL_MS = 30000L
        private const val NODE_RESTART_MAX_ATTEMPTS = 3
        private const val RUNTIME_DIR_NAME = "nodejs-project-0.4.0"
        private const val PRESERVE_DIR_NAME = "botduta-preserved-data"

        @Volatile
        private var nodeStarted = false

        /**
         * Token autentikasi API lokal (vc56+), disimpan hanya di filesDir
         * privat aplikasi. Dibuat oleh Kotlin lebih dulu agar MainActivity
         * bisa menyuntikkannya ke WebView; main.js membaca file yang sama
         * dan membuatnya sendiri bila belum ada (mode desktop/pengujian).
         */
        @Synchronized
        fun ensureApiToken(context: Context): String {
            val file = File(context.filesDir, "api-token.txt")
            try {
                if (file.isFile) {
                    val existing = file.readText().trim()
                    if (existing.length >= 32) return existing
                }
            } catch (_: Exception) {
            }
            val bytes = ByteArray(32)
            SecureRandom().nextBytes(bytes)
            val token = bytes.joinToString("") { "%02x".format(it) }
            try {
                file.writeText(token + "\n")
                file.setReadable(true, true)
                file.setWritable(true, true)
            } catch (_: Exception) {
            }
            return token
        }
    }

    private var wakeLock: PowerManager.WakeLock? = null
    private var wifiLock: WifiManager.WifiLock? = null
    private val wakeLockHandler = Handler(Looper.getMainLooper())
    private val wakeLockRenewal = Runnable {
        if (wakeLock != null) acquireWakeLock()
    }

    @Volatile
    private var serviceDestroyed = false
    private var nodeRestartAttempts = 0
    private var serviceStartedAtMs = 0L
    private val heartbeatNotificationRenewal = object : Runnable {
        override fun run() {
            updateForegroundNotification()
            wakeLockHandler.postDelayed(this, HEARTBEAT_NOTIFICATION_INTERVAL_MS)
        }
    }

    external fun startNodeWithArguments(arguments: Array<String>): Int

    override fun onCreate() {
        super.onCreate()
        try {
            System.loadLibrary("node")
            System.loadLibrary("native-lib")
        } catch (error: Throwable) {
            Log.e(TAG, "Gagal memuat libnode/native-lib", error)
        }
        serviceStartedAtMs = System.currentTimeMillis()
        createNotificationChannel()
        startForegroundCompat()
        acquireWakeLock()
        acquireWifiLock()
        writeBackgroundStatus("created")
        startHeartbeatNotifications()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        startRuntimeOnce()
        writeBackgroundStatus("started")
        return START_STICKY
    }

    override fun onDestroy() {
        serviceDestroyed = true
        wakeLockHandler.removeCallbacks(heartbeatNotificationRenewal)
        writeBackgroundStatus("destroyed")
        releaseWakeLock()
        releaseWifiLock()
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    private fun startForegroundCompat() {
        val notification = buildForegroundNotification()
        if (Build.VERSION.SDK_INT >= 34) {
            startForeground(NOTIFICATION_ID, notification, android.content.pm.ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }
    }

    private fun buildForegroundNotification(): Notification {
        val openAppIntent = PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_IMMUTABLE
        )
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_dutacraft)
            .setContentTitle("DutaCRAFT aktif")
            .setContentText(readHeartbeatSummary())
            .setContentIntent(openAppIntent)
            .setOngoing(true)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .build()
    }

    private fun readHeartbeatSummary(): String {
        val fallback = "Runtime bot Minecraft berjalan. Ketuk untuk membuka aplikasi."
        return try {
            val file = File(filesDir, "runtime-heartbeat.json")
            if (!file.isFile) {
                fallback
            } else {
                val json = JSONObject(file.readText())
                val online = json.optInt("botsOnline", 0)
                val desired = json.optInt("desiredRunning", 0)
                if (desired > 0) {
                    "$online/$desired bot terhubung. Ketuk untuk membuka aplikasi."
                } else {
                    fallback
                }
            }
        } catch (_: Exception) {
            fallback
        }
    }

    private fun updateForegroundNotification() {
        if (serviceDestroyed) return
        try {
            val manager = getSystemService(NotificationManager::class.java)
            manager?.notify(NOTIFICATION_ID, buildForegroundNotification())
        } catch (error: Exception) {
            Log.w(TAG, "Notifikasi heartbeat gagal diperbarui: ${error.message}")
        }
    }

    private fun startHeartbeatNotifications() {
        wakeLockHandler.removeCallbacks(heartbeatNotificationRenewal)
        wakeLockHandler.postDelayed(heartbeatNotificationRenewal, HEARTBEAT_NOTIFICATION_INTERVAL_MS)
    }

    private fun writeBackgroundStatus(event: String) {
        try {
            val powerManager = getSystemService(POWER_SERVICE) as PowerManager
            val ignoringBattery = try {
                powerManager.isIgnoringBatteryOptimizations(packageName)
            } catch (_: Exception) {
                false
            }
            val notificationGranted = if (Build.VERSION.SDK_INT >= 33) {
                ContextCompat.checkSelfPermission(
                    this,
                    android.Manifest.permission.POST_NOTIFICATIONS
                ) == PackageManager.PERMISSION_GRANTED
            } else {
                true
            }
            val json = JSONObject()
                .put("event", event)
                .put("updatedAt", System.currentTimeMillis())
                .put("serviceStartedAt", serviceStartedAtMs)
                .put("ignoringBatteryOptimizations", ignoringBattery)
                .put("notificationPermissionGranted", notificationGranted)
                .put("deviceManufacturer", Build.MANUFACTURER ?: "")
                .put("androidSdk", Build.VERSION.SDK_INT)
            File(filesDir, "background-status.json").writeText(json.toString())
        } catch (_: Exception) {
        }
    }

    private fun acquireWakeLock() {
        try {
            val powerManager = getSystemService(POWER_SERVICE) as PowerManager
            val lock = wakeLock ?: powerManager.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "DutaCRAFT:Runtime").apply {
                setReferenceCounted(false)
            }
            wakeLock = lock
            // Timeout wajib ada: tanpa batas, lock bisa tertahan selamanya
            // bila service mati abnormal. Lock diperbarui berkala oleh
            // wakeLockRenewal selama service hidup, jadi koneksi bot tetap
            // terjaga tanpa menahan CPU tanpa akhir.
            if (lock.isHeld) lock.release()
            lock.acquire(WAKE_LOCK_TIMEOUT_MS)
            wakeLockHandler.removeCallbacks(wakeLockRenewal)
            wakeLockHandler.postDelayed(wakeLockRenewal, WAKE_LOCK_RENEW_INTERVAL_MS)
        } catch (error: Exception) {
            Log.w(TAG, "WakeLock tidak bisa diambil: ${error.message}")
            wakeLock = null
        }
    }

    private fun releaseWakeLock() {
        wakeLockHandler.removeCallbacks(wakeLockRenewal)
        try {
            if (wakeLock?.isHeld == true) wakeLock?.release()
        } catch (_: Exception) {
        }
        wakeLock = null
    }

    private fun acquireWifiLock() {
        // Tahan radio WiFi tetap menyala penuh selama runtime hidup. Tanpa
        // ini, sebagian HP (terutama Transsion/XOS) mematikan WiFi saat
        // layar mati demi hemat baterai; socket bot lalu putus di tengah
        // ("write ECONNABORTED") meski prosesnya sendiri tidak dibekukan.
        try {
            val wifiManager = getSystemService(WIFI_SERVICE) as WifiManager
            val lock = wifiLock ?: wifiManager.createWifiLock(
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    WifiManager.WIFI_MODE_FULL_LOW_LATENCY
                } else {
                    WifiManager.WIFI_MODE_FULL
                },
                "DutaCRAFT:RuntimeWifi"
            ).apply { setReferenceCounted(false) }
            wifiLock = lock
            if (!lock.isHeld) lock.acquire()
        } catch (error: Exception) {
            Log.w(TAG, "WifiLock tidak bisa diambil: ${error.message}")
            wifiLock = null
        }
    }

    private fun releaseWifiLock() {
        try {
            if (wifiLock?.isHeld == true) wifiLock?.release()
        } catch (_: Exception) {
        }
        wifiLock = null
    }

    private fun hasDesiredRunningBots(): Boolean {
        return try {
            val stateDir = File(filesDir, "$RUNTIME_DIR_NAME/botduta/data/state")
            val files = stateDir.listFiles() ?: return false
            files.any { file ->
                file.isFile && file.extension == "json" && try {
                    file.readText().contains("\"desiredRunning\": true")
                } catch (_: Exception) {
                    false
                }
            }
        } catch (_: Exception) {
            false
        }
    }

    private fun nodeHeapFlag(): String {
        // Batasi heap V8 secara adaptif terhadap total RAM device. Di HP
        // 3 GB, heap Node yang tumbuh tak terbatas membuat proses cepat
        // menjadi kandidat low-memory killer; di HP besar batasnya longgar.
        // Flag ditaruh sebelum path script pada argv Node, jadi dari sisi JS
        // process.argv tidak berubah (argv[2] tetap filesDir).
        val mb = try {
            val manager = getSystemService(ACTIVITY_SERVICE) as ActivityManager
            val info = ActivityManager.MemoryInfo()
            manager.getMemoryInfo(info)
            val gb = info.totalMem / 1_000_000_000.0
            when {
                gb >= 8.0 -> 512
                gb >= 5.0 -> 384
                gb >= 2.7 -> 256
                else -> 192
            }
        } catch (_: Exception) {
            256
        }
        return "--max-old-space-size=$mb"
    }

    private fun startRuntimeOnce() {
        synchronized(BotRuntimeService::class.java) {
            if (nodeStarted) return
            nodeStarted = true
        }
        Thread({
            var exitCode: Int? = null
            try {
                val projectDir = File(filesDir, RUNTIME_DIR_NAME)
                ensureRuntimeExtracted(projectDir)
                ensureApiToken(this@BotRuntimeService)
                require(File(projectDir, "node_modules/mineflayer/package.json").isFile) { "Mineflayer tidak ikut terkemas" }
                require(File(projectDir, "node_modules/minecraft-protocol/package.json").isFile) { "minecraft-protocol tidak ikut terkemas" }
                require(File(projectDir, "node_modules/minecraft-data/package.json").isFile) { "minecraft-data tidak ikut terkemas" }
                require(File(projectDir, "package-lock.json").isFile) { "package-lock.json tidak ikut terkemas" }
                require(File(projectDir, "runtime-pins.json").isFile) { "runtime-pins.json tidak ikut terkemas" }
                require(File(projectDir, "runtime-build-info.json").isFile) { "runtime-build-info.json tidak ikut terkemas" }
                // argv[2] = filesDir (folder data persisten): profil bot,
                // settings global dan log console disimpan di sana oleh main.js.
                Log.i(TAG, "Memulai Node runtime (main=${File(projectDir, "main.js").absolutePath}, data=${filesDir.absolutePath})")
                exitCode = startNodeWithArguments(
                    arrayOf("node", nodeHeapFlag(), File(projectDir, "main.js").absolutePath, filesDir.absolutePath)
                )
                Log.e(TAG, "Node runtime exited with code $exitCode")
            } catch (error: Throwable) {
                // Throwable (bukan Exception saja) agar UnsatisfiedLinkError
                // dari libnode yang gagal dimuat juga tercatat, bukan crash diam-diam.
                Log.e(TAG, "Runtime startup failed", error)
            } finally {
                synchronized(BotRuntimeService::class.java) { nodeStarted = false }
                val shouldRestart = !serviceDestroyed &&
                    nodeRestartAttempts < NODE_RESTART_MAX_ATTEMPTS &&
                    hasDesiredRunningBots()
                if (shouldRestart) {
                    nodeRestartAttempts++
                    val delayMs = 3000L * nodeRestartAttempts
                    Log.w(TAG, "Node runtime berhenti (code=$exitCode); hidupkan ulang dalam ${delayMs}ms (percobaan $nodeRestartAttempts).")
                    wakeLockHandler.postDelayed({
                        if (!serviceDestroyed) startRuntimeOnce()
                    }, delayMs)
                } else {
                    stopSelf()
                }
            }
        }, "DutaCRAFT-Node-Runtime").start()
    }

    /**
     * Ekstrak assets/nodejs-project ke filesDir bila fingerprint berubah.
     * Folder botduta/data (state resume per username) dicadangkan ke cache
     * dan dikembalikan setelah ekstraksi, agar update APK tidak menghapus
     * state Recovery bot.
     */
    private fun ensureRuntimeExtracted(projectDir: File) {
        val runtimeMarker = File(projectDir, ".botduta-runtime-fingerprint")
        val manifestText = assets.open("nodejs-project/runtime-manifest.json")
            .bufferedReader().use { it.readText().trim() }
        // Fingerprint WAJIB berubah setiap APK diperbarui. Isi manifest hasil
        // CI hanya berubah bila lockfile berubah, jadi perubahan file JS saja
        // dulu membuat ekstraksi lama tertahan dan kode lama terus berjalan
        // meski APK baru sudah terpasang.
        val packageInfo = packageManager.getPackageInfo(packageName, 0)
        val expectedManifest = manifestText + "|" + packageInfo.lastUpdateTime + "|" + packageInfo.versionName
        require(expectedManifest.isNotBlank()) { "Runtime manifest kosong" }

        val preservedData = File(cacheDir, PRESERVE_DIR_NAME)
        val existingStateDir = File(projectDir, "botduta/data")
        val needsExtract =
            !runtimeMarker.exists() || runtimeMarker.readText().trim() != expectedManifest

        if (!needsExtract) {
            // Tetap pastikan main.js terbaru terpasang bila marker sama tapi
            // file hilang (mis. pembersihan parsial oleh sistem).
            if (File(projectDir, "main.js").isFile) return
        }

        var backedUp = false
        if (existingStateDir.isDirectory) {
            try {
                preservedData.deleteRecursively()
                copyDirectory(existingStateDir, preservedData)
                backedUp = preservedData.exists() && (preservedData.listFiles()?.isNotEmpty() == true)
            } catch (error: Exception) {
                Log.w(TAG, "Cadangan state resume gagal: ${error.message}")
            }
        }

        projectDir.deleteRecursively()
        Log.i(TAG, "Mulai ekstraksi runtime ke ${projectDir.absolutePath}")
        extractNodeProjectAssets(projectDir)
        runtimeMarker.writeText(expectedManifest)

        if (backedUp) {
            try {
                val restoredDir = File(projectDir, "botduta/data")
                restoredDir.mkdirs()
                copyDirectory(preservedData, restoredDir)
            } catch (error: Exception) {
                Log.w(TAG, "Pemulihan state resume gagal: ${error.message}")
            }
        }
    }

    private fun copyDirectory(source: File, destination: File) {
        if (!source.isDirectory) return
        destination.mkdirs()
        source.listFiles()?.forEach { child ->
            val target = File(destination, child.name)
            if (child.isDirectory) copyDirectory(child, target) else child.copyTo(target, overwrite = true)
        }
    }

    /**
     * Ekstrak assets/nodejs-project dari APK dalam SATU lintasan sequential
     * (APK adalah file ZIP). Cara lama memakai AssetManager.list() rekursif
     * untuk setiap folder — dengan puluhan ribu file di node_modules
     * (snapshot minecraft-data ~441MB) itu sangat lambat di emulator/device
     * dan Node tidak kunjung start (smoke test timeout). ZipFile membaca
     * central directory sekali lalu men-stream tiap entri secara berurutan.
     */
    private fun extractNodeProjectAssets(projectDir: File) {
        val prefix = "assets/nodejs-project/"
        var fileCount = 0
        ZipFile(File(applicationInfo.sourceDir)).use { zip ->
            val entries = zip.entries()
            while (entries.hasMoreElements()) {
                val entry = entries.nextElement()
                if (entry.isDirectory || !entry.name.startsWith(prefix)) continue
                val relative = entry.name.removePrefix(prefix)
                if (relative.isEmpty()) continue
                val dest = File(projectDir, relative)
                dest.parentFile?.mkdirs()
                zip.getInputStream(entry).use { input ->
                    dest.outputStream().use { output -> input.copyTo(output, 64 * 1024) }
                }
                fileCount++
                if (fileCount % 1000 == 0) {
                    Log.i(TAG, "Ekstraksi runtime: $fileCount file (terakhir: ${entry.name})")
                }
            }
        }
        Log.i(TAG, "Ekstraksi runtime selesai: $fileCount file")
    }

    private fun createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val channel = NotificationChannel(CHANNEL_ID, "DutaCRAFT Runtime", NotificationManager.IMPORTANCE_LOW)
            channel.description = "Menampilkan status runtime bot Minecraft yang dimulai pengguna"
            getSystemService(NotificationManager::class.java).createNotificationChannel(channel)
        }
    }
}
