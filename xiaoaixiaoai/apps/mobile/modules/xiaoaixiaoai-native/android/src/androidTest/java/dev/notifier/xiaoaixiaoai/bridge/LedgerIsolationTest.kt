package dev.notifier.xiaoaixiaoai.bridge

import android.app.Activity
import android.app.Instrumentation
import android.content.Context
import android.content.ContextWrapper
import android.content.SharedPreferences
import android.os.Bundle
import org.json.JSONObject
import java.net.InetAddress
import java.net.ServerSocket
import java.util.UUID
import java.util.concurrent.FutureTask
import java.util.concurrent.TimeUnit

/** QA-only instrumentation. A private preference file and an in-process
 * receiver isolate all test data from the installed application's accounts. */
class LedgerIsolationTest : Instrumentation() {
  override fun onCreate(arguments: Bundle?) {
    super.onCreate(arguments)
    start()
  }

  override fun onStart() {
    val result = Bundle()
    var ok = false
    try {
      check(targetContext.packageName.endsWith(".amesqa"))
      val name = "ledger-test-" + UUID.randomUUID()
      val isolated = object : ContextWrapper(targetContext) {
        override fun getApplicationContext(): Context = this
        override fun getSharedPreferences(key: String?, mode: Int): SharedPreferences =
          baseContext.getSharedPreferences(name, Context.MODE_PRIVATE)
      }
      try {
        verify(isolated)
        result.putString("stream", "OK: ownership, restart, mismatched and late receipts, revocation")
        ok = true
      } finally {
        targetContext.deleteSharedPreferences(name)
      }
    } catch (t: Throwable) {
      result.putString("stream", "FAILED: " + t.javaClass.simpleName + " at " + t.stackTrace.firstOrNull())
    }
    finish(if (ok) Activity.RESULT_OK else Activity.RESULT_CANCELED, result)
  }

  private fun verify(ctx: Context) {
    val p = Prefs(ctx)
    val raw = ctx.getSharedPreferences("isolated", Context.MODE_PRIVATE)
    val legacy = "[{\"externalId\":\"legacy\"}]"
    raw.edit().putString("wcPendingQueue", legacy).apply()
    ServerSocket(0, 1, InetAddress.getByName("127.0.0.1")).use { server ->
      server.soTimeout = 25000
      val url = "http://127.0.0.1:${server.localPort}"
      val a = Prefs.Pairing(url, "synthetic-a")
      val b = Prefs.Pairing(url, "synthetic-b")
      fun switch(pair: Prefs.Pairing) {
        p.configure(pair.server, pair.token, true, setOf("reminder"), "test")
      }
      fun queue(pair: Prefs.Pairing, id: String) {
        p.enqueuePendingLedger(pair, JSONObject().put("externalId", id))
      }
      switch(a)
      check(p.syncLedger(a, true, "a-snapshot"))
      queue(a, "a1")
      queue(a, "a1")
      check(Prefs(ctx).pendingLedger(a).size == 1)
      check(raw.all.keys.none { it.contains("synthetic") })
      switch(b)
      check(p.ledgerPairing() == null && p.ledgerSnapshot == null)
      check(!p.syncLedger(a, true, "stale"))
      check(p.syncLedger(b, true, "b-snapshot"))
      check(p.pendingLedger(b).isEmpty() && p.pendingLedger(a).isEmpty())
      queue(b, "b1")
      switch(a)
      check(p.syncLedger(a, true, "a-snapshot"))
      check(p.pendingLedger(a).single().getString("externalId") == "a1")
      fun respond(ack: String, changePair: Boolean) {
        val task = FutureTask<Unit> {
          server.accept().use { socket ->
            socket.soTimeout = 10000
            val reader = socket.getInputStream().bufferedReader()
            val headers = generateSequence { reader.readLine() }.takeWhile { it.isNotEmpty() }.toList()
            check(headers.any { it.equals("Authorization: Bearer synthetic-a", ignoreCase = true) })
            val size = headers.first { it.startsWith("Content-Length:", true) }.substringAfter(":").trim().toInt()
            val body = CharArray(size)
            var at = 0
            while (at < size) {
              val n = reader.read(body, at, size - at)
              check(n > 0)
              at += n
            }
            check(JSONObject(String(body)).getString("externalId") == "a1")
            if (changePair) {
              switch(b)
              check(p.syncLedger(b, true, "b-snapshot"))
            }
            val data = JSONObject().put("transaction", JSONObject().put("externalId", ack))
              .put("state", JSONObject().put("value", "late")).toString()
            val response = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n" +
              "Connection: close\r\nContent-Length: ${data.length}\r\n\r\n$data"
            socket.getOutputStream().write(response.toByteArray())
          }
        }
        Thread(task, "ledger-loopback").start()
        LedgerSync.flushPending(ctx)
        task.get(30, TimeUnit.SECONDS)
      }
      respond("other", false)
      check(p.pendingLedger(a).size == 1 && p.ledgerSnapshot == "a-snapshot")
      respond("a1", true)
      check(p.ledgerSnapshot == "b-snapshot" && p.pendingLedger(b).single().getString("externalId") == "b1")
      switch(a)
      check(p.syncLedger(a, true, "a-snapshot"))
      check(p.pendingLedger(a).isEmpty())
      check(raw.getString("wcPendingQueue", null) == legacy)
      p.revoke(a)
      check(p.ledgerPairing() == null && p.ledgerSnapshot == null)
    }
  }
}
