package app.bandival.android.notify

import android.annotation.SuppressLint
import android.app.Notification
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import androidx.work.workDataOf
import app.bandival.android.BandivalApp
import app.bandival.android.data.ApiException
import app.bandival.android.security.AppLock
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put
import java.time.Instant

enum class RsvpStatus(val api: String, val label: String) {
    Yes("available", "Kann"),
    Maybe("maybe", "Vielleicht"),
    No("unavailable", "Kann nicht"),
}

/** An event that can be answered right from its notification – until it starts. */
data class RsvpRequest(val eventId: String, val until: Instant) {
    companion object {
        private val UUID = Regex("[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}")

        fun from(payload: JsonObject?, now: Instant = Instant.now()): RsvpRequest? {
            fun text(key: String) = (payload?.get(key) as? JsonPrimitive)?.contentOrNull
            val eventId = text("eventId")?.takeIf { UUID.matches(it) } ?: return null
            val until = text("rsvpUntil")?.let { value -> runCatching { Instant.parse(value) }.getOrNull() } ?: return null
            return if (until > now) RsvpRequest(eventId, until) else null
        }
    }
}

/**
 * Receives a tap on "Kann / Vielleicht / Kann nicht" and hands it to [RsvpWorker]. The answer is saved with the
 * app's own login; without network it is sent as soon as there is a connection.
 */
class RsvpReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val eventId = intent.getStringExtra(KEY_EVENT) ?: return
        val status = intent.getStringExtra(KEY_STATUS) ?: return
        val title = intent.getStringExtra(KEY_TITLE).orEmpty()
        val notificationId = intent.getStringExtra(KEY_NOTIFICATION) ?: return
        val label = RsvpStatus.entries.firstOrNull { it.api == status }?.label ?: return
        // Replaces the notification at once: the buttons are gone, nobody taps twice.
        show(context, notificationId, eventId, title, "$label – wird gesendet …", timeoutMs = null)
        val work = OneTimeWorkRequestBuilder<RsvpWorker>()
            .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
            .setInputData(
                workDataOf(KEY_EVENT to eventId, KEY_STATUS to status, KEY_TITLE to title, KEY_NOTIFICATION to notificationId, KEY_UNTIL to intent.getLongExtra(KEY_UNTIL, 0)),
            )
            .build()
        // One answer per event: the last tap wins.
        WorkManager.getInstance(context).enqueueUniqueWork("rsvp-$eventId", ExistingWorkPolicy.REPLACE, work)
    }

    companion object {
        internal const val KEY_EVENT = "eventId"
        internal const val KEY_STATUS = "status"
        internal const val KEY_TITLE = "title"
        internal const val KEY_NOTIFICATION = "notificationId"
        internal const val KEY_UNTIL = "until"

        /** Adds the answer buttons. With the app lock enabled Android asks for fingerprint or PIN first. */
        fun addActions(context: Context, builder: NotificationCompat.Builder, request: RsvpRequest, notificationId: String, title: String) {
            val locked = AppLock.isEnabled(context)
            if (locked && Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return // cannot be protected there – open the app instead
            for (status in RsvpStatus.entries) {
                val intent = Intent(context, RsvpReceiver::class.java)
                    // Makes the pending intents distinguishable (extras do not count).
                    .setData(Uri.parse("bandival://rsvp/${request.eventId}/${status.api}/$notificationId"))
                    .putExtra(KEY_EVENT, request.eventId)
                    .putExtra(KEY_STATUS, status.api)
                    .putExtra(KEY_TITLE, title)
                    .putExtra(KEY_NOTIFICATION, notificationId)
                    .putExtra(KEY_UNTIL, request.until.toEpochMilli())
                val pending = PendingIntent.getBroadcast(context, 0, intent, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
                builder.addAction(NotificationCompat.Action.Builder(null, status.label, pending).setAuthenticationRequired(locked).build())
            }
        }

        @SuppressLint("MissingPermission") // checked in canNotify()
        internal fun show(context: Context, notificationId: String, eventId: String, title: String, text: String, timeoutMs: Long?) {
            if (!NotificationWorker.canNotify(context)) return
            val built: Notification = NotificationWorker.builder(context, notificationId, title, text, "/app/events/$eventId")
                .setSilent(true)
                .apply { if (timeoutMs != null) setTimeoutAfter(timeoutMs) }
                .build()
            runCatching { NotificationManagerCompat.from(context).notify(notificationId.hashCode(), built) }
        }
    }
}

class RsvpWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
    override suspend fun doWork(): Result {
        val eventId = inputData.getString(RsvpReceiver.KEY_EVENT) ?: return Result.failure()
        val status = inputData.getString(RsvpReceiver.KEY_STATUS) ?: return Result.failure()
        val title = inputData.getString(RsvpReceiver.KEY_TITLE).orEmpty()
        val notificationId = inputData.getString(RsvpReceiver.KEY_NOTIFICATION) ?: return Result.failure()
        val label = RsvpStatus.entries.firstOrNull { it.api == status }?.label ?: return Result.failure()

        fun report(text: String, timeoutMs: Long? = null) = RsvpReceiver.show(applicationContext, notificationId, eventId, title, text, timeoutMs)

        // Offline for so long that the event has started meanwhile.
        if (System.currentTimeMillis() > inputData.getLong(RsvpReceiver.KEY_UNTIL, Long.MAX_VALUE)) {
            report("Nicht gesendet: Der Termin hat schon begonnen.")
            return Result.failure()
        }
        val api = BandivalApp.from(applicationContext).repository.api
        try {
            api.send("PUT", "/api/events/$eventId/availability", buildJsonObject { put("status", status) })
        } catch (error: ApiException) {
            // No connection or a restarting server: WorkManager tries again with increasing delays.
            if (error.status == 0 || error.status >= 500 || error.status == 429) return Result.retry()
            report(if (error.status == 401) "Nicht gesendet: Bitte melde dich in der App neu an." else "Nicht gesendet: ${error.message}")
            return Result.failure()
        }
        runCatching { api.send("PATCH", "/api/notifications", buildJsonObject { put("notificationId", notificationId) }) }
        report("Antwort gespeichert: $label", timeoutMs = 60_000)
        return Result.success()
    }
}
