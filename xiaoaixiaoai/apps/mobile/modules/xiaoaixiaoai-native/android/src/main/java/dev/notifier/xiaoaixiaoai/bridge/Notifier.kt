package dev.notifier.xiaoaixiaoai.bridge

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.ContentResolver
import android.content.Context
import android.content.Intent
import android.media.AudioAttributes
import android.media.MediaPlayer
import android.net.ConnectivityManager
import android.net.Network
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONObject
import java.util.concurrent.TimeUnit

// Android settings are bound to these IDs; changing them replaces old cached channel preferences.
const val ALERT_CHANNEL = "pocket_alerts_v2"
private const val LEGACY_ALERT_CHANNEL = "pocket_alerts"
const val STATUS_CHANNEL = "pocket_status_v2"
private const val LEGACY_STATUS_CHANNEL = "pocket_status"

internal fun alertSoundUri(ctx: Context): Uri {
  // Keep a direct R.raw reference so Android resource shrinking never strips the WAV asset.
  val rawId = ctx.resources.getIdentifier("aemeath_dingdong", "raw", ctx.packageName).takeIf { it != 0 }
    ?: R.raw.aemeath_dingdong
  return Uri.parse("${ContentResolver.SCHEME_ANDROID_RESOURCE}://${ctx.packageName}/$rawId")
}

fun ensureChannels(ctx: Context) {
  if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
  val nm = ctx.getSystemService(NotificationManager::class.java)
  nm.deleteNotificationChannel(LEGACY_STATUS_CHANNEL)
  nm.deleteNotificationChannel(LEGACY_ALERT_CHANNEL)
  if (nm.getNotificationChannel(ALERT_CHANNEL) == null) {
    val attrs = AudioAttributes.Builder()
      .setUsage(AudioAttributes.USAGE_NOTIFICATION)
      .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
      .build()
    nm.createNotificationChannel(
      NotificationChannel(ALERT_CHANNEL, "agent 提醒", NotificationManager.IMPORTANCE_HIGH).apply {
        description = "agent 在等你、跑完了，以及你让助理设的提醒"
        enableVibration(true)
        vibrationPattern = longArrayOf(0, 140, 80, 140)
        setSound(alertSoundUri(ctx), attrs)
      },
    )
  }
  if (nm.getNotificationChannel(STATUS_CHANNEL) == null) {
    nm.createNotificationChannel(
      NotificationChannel(STATUS_CHANNEL, "后台在线", NotificationManager.IMPORTANCE_LOW).apply {
        description = "保持和服务器的连接，提醒才能及时到达"
        setShowBadge(false)
        setSound(null, null)
        enableVibration(false)
      },
    )
  }
}

fun alertChannelSoundAllowed(ctx: Context): Boolean {
  if (!NotificationManagerCompat.from(ctx).areNotificationsEnabled()) return false
  if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return true
  ensureChannels(ctx)
  val ch = ctx.getSystemService(NotificationManager::class.java).getNotificationChannel(ALERT_CHANNEL) ?: return true
  return ch.importance >= NotificationManager.IMPORTANCE_DEFAULT && ch.sound != null
}

@Volatile private var previewPlayer: MediaPlayer? = null
private val previewLock = Any()

/** Plays the bundled Aemeath "dingdong" chime on the notification audio stream for in-settings audition. */
fun playAlertSound(ctx: Context) {
  val uri = alertSoundUri(ctx)
  val player = MediaPlayer()
  try {
    player.setAudioAttributes(
      AudioAttributes.Builder()
        .setUsage(AudioAttributes.USAGE_NOTIFICATION)
        .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
        .build(),
    )
    player.setDataSource(ctx, uri)
    player.setOnCompletionListener { mp ->
      synchronized(previewLock) {
        if (previewPlayer === mp) previewPlayer = null
      }
      try { mp.release() } catch (_: Throwable) {}
    }
    player.setOnErrorListener { mp, _, _ ->
      synchronized(previewLock) {
        if (previewPlayer === mp) previewPlayer = null
      }
      try { mp.release() } catch (_: Throwable) {}
      true
    }
    player.prepare()
    val old = synchronized(previewLock) {
      val prev = previewPlayer
      previewPlayer = player
      prev
    }
    try { old?.stop() } catch (_: Throwable) {}
    try { old?.release() } catch (_: Throwable) {}
    player.start()
  } catch (_: Throwable) {
    try { player.release() } catch (_: Throwable) {}
  }
}

/** Opens the app on the assistant (deep link handled by expo-router). */
fun openAppIntent(ctx: Context, path: String = "assistant"): PendingIntent {
  val i = Intent(Intent.ACTION_VIEW, Uri.parse("xiaoaixiaoai://$path")).apply {
    setPackage(ctx.packageName)
    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
  }
  return PendingIntent.getActivity(ctx, path.hashCode(), i, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
}

/**
 * Keeps /v1/notify open and turns notices into phone notifications. It is a
 * separate socket from the app's main one, so the two never replace each other.
 */
class Notifier(private val ctx: Context) {
  private val prefs = Prefs(ctx)
  private val main = Handler(Looper.getMainLooper())
  private val client = OkHttpClient.Builder()
    .pingInterval(20, TimeUnit.SECONDS)
    .readTimeout(0, TimeUnit.MILLISECONDS)
    .connectTimeout(15, TimeUnit.SECONDS)
    .build()
  private var ws: WebSocket? = null
  private var running = false
  private var backoff = 2_000L
  private var target: Prefs.Pairing? = null
  @Volatile private var lastActivityAt = 0L
  @Volatile private var pingSentAt = 0L
  @Volatile var connected = false
    private set
  private val retry = Runnable { connect() }
  private val pingWatchdog = Runnable {
    if (!running) return@Runnable
    val sent = pingSentAt
    if (sent > 0L && lastActivityAt < sent) {
      pingSentAt = 0L
      main.removeCallbacks(retry)
      backoff = 2_000L
      connect()
    }
  }
  private var netCallback: ConnectivityManager.NetworkCallback? = null

  fun start() {
    if (running && target?.let(prefs::matches) == true) {
      ensureAlive()
      return
    }
    stop()
    target = prefs.pairing() ?: return
    running = true
    lastActivityAt = SystemClock.elapsedRealtime()
    pingSentAt = 0L
    connect()
    watchNetwork()
  }

  /**
   * Called when the keepalive alarm or OS wake fires: probes idle sockets with an app-level ping
   * instead of tearing down healthy silent connections every 5 minutes.
   */
  fun ensureAlive() {
    if (!running || target?.let(prefs::matches) != true) {
      start()
      return
    }
    Thread { LedgerSync.flushPending(ctx) }.start()
    val now = SystemClock.elapsedRealtime()
    val curWs = ws
    if (!connected || curWs == null) {
      main.post {
        if (!running) return@post
        main.removeCallbacks(retry)
        main.removeCallbacks(pingWatchdog)
        pingSentAt = 0L
        backoff = 2_000L
        connect()
      }
      return
    }
    if (now - lastActivityAt > 65_000L) {
      val prevPing = pingSentAt
      if (prevPing > 0L && lastActivityAt < prevPing && now - prevPing > 12_000L) {
        main.post {
          if (!running) return@post
          main.removeCallbacks(retry)
          main.removeCallbacks(pingWatchdog)
          pingSentAt = 0L
          backoff = 2_000L
          connect()
        }
        return
      }
      pingSentAt = now
      val ok = try { curWs.send("""{"type":"ping"}""") } catch (_: Throwable) { false }
      if (!ok) {
        main.post {
          if (!running) return@post
          main.removeCallbacks(retry)
          main.removeCallbacks(pingWatchdog)
          pingSentAt = 0L
          backoff = 2_000L
          connect()
        }
      } else {
        main.removeCallbacks(pingWatchdog)
        main.postDelayed(pingWatchdog, 12_000L)
      }
    }
  }

  fun stop() {
    running = false
    target = null
    pingSentAt = 0L
    main.removeCallbacks(retry)
    main.removeCallbacks(pingWatchdog)
    try { ws?.close(1000, "bye") } catch (_: Throwable) {}
    ws = null
    connected = false
    netCallback?.let {
      try { ctx.getSystemService(ConnectivityManager::class.java).unregisterNetworkCallback(it) } catch (_: Throwable) {}
    }
    netCallback = null
  }

  private fun watchNetwork() {
    if (netCallback != null) return
    val cb = object : ConnectivityManager.NetworkCallback() {
      override fun onAvailable(network: Network) {
        main.post {
          val stale = SystemClock.elapsedRealtime() - lastActivityAt > 45_000L
          if (running && (!connected || stale)) {
            main.removeCallbacks(retry)
            backoff = 2_000L
            connect()
          }
        }
      }

      override fun onLost(network: Network) {
        main.post {
          if (running && connected) {
            connected = false
            XiaoaiBus.emit("onNotifier", mapOf("connected" to false, "reason" to "network_lost"))
          }
        }
      }
    }
    try {
      ctx.getSystemService(ConnectivityManager::class.java).registerDefaultNetworkCallback(cb)
      netCallback = cb
    } catch (_: Throwable) {}
  }

  private fun connect() {
    val pair = target ?: return
    if (!running) return
    val since = prefs.since(pair) ?: return
    try { ws?.cancel() } catch (_: Throwable) {}
    // The token rides in a header: a URL ends up in reverse-proxy access logs.
    val req = Request.Builder().url(wsUrl(pair.server, "/v1/notify") + "?since=" + since).header("Authorization", "Bearer ${pair.token}").build()
    ws = client.newWebSocket(req, object : WebSocketListener() {
      override fun onOpen(webSocket: WebSocket, response: Response) {
        Thread { LedgerSync.flushPending(ctx) }.start()
        main.post {
          if (!current(webSocket, pair)) return@post
          connected = true
          lastActivityAt = SystemClock.elapsedRealtime()
          pingSentAt = 0L
          main.removeCallbacks(pingWatchdog)
          backoff = 2_000L
          XiaoaiBus.emit("onNotifier", mapOf("connected" to true, "reason" to "open"))
        }
      }

      override fun onMessage(webSocket: WebSocket, text: String) {
        lastActivityAt = SystemClock.elapsedRealtime()
        pingSentAt = 0L
        main.removeCallbacks(pingWatchdog)
        val o = try { JSONObject(text) } catch (_: Throwable) { return }
        when (o.optString("type")) {
          "hello" -> main.post {
            if (current(webSocket, pair)) prefs.seedCursor(pair, since)
          }
          "pong" -> Unit
          "notice" -> {
            val n = o.optJSONObject("notice") ?: return
            main.post { if (current(webSocket, pair)) handle(pair, n) }
          }
        }
      }

      override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
        val reason = response?.let { "http_${it.code}" } ?: (t::class.simpleName ?: "failure")
        lost(webSocket, response?.code == 401, reason)
      }

      override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
        webSocket.close(1000, null)
        if (code == 4001 || code == 4401) lost(webSocket, true, "revoked_$code")
      }

      override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
        lost(webSocket, code == 4001 || code == 4401, "closed_$code")
      }
    })
  }

  private fun current(socket: WebSocket, pair: Prefs.Pairing): Boolean =
    running && socket === ws && target === pair && prefs.matches(pair)

  private fun lost(socket: WebSocket, revoked: Boolean, reason: String) {
    main.post {
      val pair = target ?: return@post
      if (!current(socket, pair)) return@post
      connected = false
      XiaoaiBus.emit("onNotifier", mapOf("connected" to false, "reason" to reason))
      if (revoked) {
        // The phone was removed from the relay: stop instead of retrying forever.
        prefs.revoke(pair)
        stop()
        XiaoaiService.sync(ctx)
        return@post
      }
      main.removeCallbacks(retry)
      main.postDelayed(retry, backoff)
      backoff = minOf(backoff * 2, 60_000L)
    }
  }

  private fun handle(pair: Prefs.Pairing, n: JSONObject) {
    val id = n.optString("id")
    val ts = n.optLong("ts")
    if (id.isEmpty() || id.length > 128 || id.contains(',') || ts <= 0 || !prefs.remember(pair, id, ts)) return
    val pm = ctx.getSystemService(Context.POWER_SERVICE) as? PowerManager
    val wl = pm?.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "xiaoaixiaoai:notify")?.apply {
      setReferenceCounted(false)
      acquire(5_000L)
    }
    try {
      XiaoaiBus.emit("onNotice", mapOf("json" to n.toString()))
      val kind = n.optString("kind")
      val channel = if (kind == "progress" && !n.has("runtimeTask") &&
          n.optString("service") in setOf("daily", "reply", "digest")) "follow" else kind
      if (!prefs.kinds.contains(channel) || !prefs.matches(pair)) return
      val task = n.optJSONObject("runtimeTask")
      val host = task?.optString("hostId")
      val session = task?.optString("sessionId")
      val agent = n.optString("agent", "")
      val original = n.optString("agentSessionKey", "")
      val event = n.optString("eventId", "")
      val affair = n.optString("affairId", "")
      val path = if (host != null && session != null && RUNTIME_ID.matches(host) && RUNTIME_ID.matches(session)) {
        "dsh-task?host=${Uri.encode(host)}&session=${Uri.encode(session)}"
      } else if (agent.length in 1..512 && original.length in 1..512) {
        "conversation?agent=${Uri.encode(agent)}&session=${Uri.encode(original)}&event=${Uri.encode(event.take(256))}"
      } else if (RUNTIME_ID.matches(affair)) {
        "affairs?affair=${Uri.encode(affair)}"
      } else if (channel == "follow" && RUNTIME_ID.matches(id)) {
        "assistant?notice=${Uri.encode(id)}"
      } else "assistant"
      post(ctx, id, n.optString("title"), n.optString("body"), path)
    } finally {
      try { if (wl?.isHeld == true) wl.release() } catch (_: Throwable) {}
    }
  }
}

private val RUNTIME_ID = Regex("[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}")

fun post(ctx: Context, id: String, title: String, body: String, path: String = "assistant") {
  ensureChannels(ctx)
  val nm = NotificationManagerCompat.from(ctx)
  if (!nm.areNotificationsEnabled()) return
  val icon = ctx.applicationInfo.icon.takeIf { it != 0 } ?: android.R.drawable.ic_dialog_info
  val b = NotificationCompat.Builder(ctx, ALERT_CHANNEL)
    .setSmallIcon(notificationIcon(ctx, icon))
    .setContentTitle(title)
    .setContentText(body)
    .setStyle(NotificationCompat.BigTextStyle().bigText(body))
    .setPriority(NotificationCompat.PRIORITY_HIGH)
    .setCategory(NotificationCompat.CATEGORY_REMINDER)
    .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
    .setAutoCancel(true)
    .setSilent(VoiceCall.current != null)
    .setContentIntent(openAppIntent(ctx, path))
  if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O && VoiceCall.current == null) {
    b.setSound(alertSoundUri(ctx))
    b.setVibrate(longArrayOf(0, 140, 80, 140))
  }
  try {
    nm.notify(id.hashCode(), b.build())
  } catch (_: SecurityException) {
    // POST_NOTIFICATIONS was revoked; nothing to show.
  }
}

/** Status bar icons must be a white silhouette. */
@Suppress("UNUSED_PARAMETER")
fun notificationIcon(ctx: Context, fallback: Int): Int = R.drawable.xiaoaixiaoai_notification
