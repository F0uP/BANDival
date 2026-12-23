package app.bandival.android.notify

import android.Manifest
import android.annotation.SuppressLint
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.NetworkType
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import app.bandival.android.BandivalApp
import app.bandival.android.MainActivity
import app.bandival.android.R
import app.bandival.android.data.AppJson
import app.bandival.android.data.NotificationsResponse
import kotlinx.serialization.json.jsonPrimitive
import java.util.concurrent.TimeUnit

/**
 * Polls unread in-app notifications every 15 minutes and shows them as Android notifications.
 * (Instant delivery without Google services: ntfy – configurable in the settings.)
 */
class NotificationWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
    @SuppressLint("MissingPermission") // checked in canNotify()
    override suspend fun doWork(): Result {
        val app = BandivalApp.from(applicationContext)
        if (app.serverUrl == null) return Result.success()
        val prefs = applicationContext.getSharedPreferences("bandival", Context.MODE_PRIVATE)
        // Ordered list (oldest first) – a StringSet has no order, capping it dropped random IDs and re-notified.
        val seenOrdered = prefs.getString(KEY_SEEN_ORDERED, null)?.split('\n')?.filter { it.isNotBlank() }
            ?: prefs.getStringSet(KEY_SEEN, emptySet()).orEmpty().toList()
        val seen = seenOrdered.toSet()
        val response = runCatching {
            AppJson.decodeFromString(NotificationsResponse.serializer(), app.repository.api.get("/api/notifications?unreadOnly=true&limit=20"))
        }.getOrElse { return Result.success() }

        val fresh = response.notifications.filter { it.id !in seen }
        if (fresh.isNotEmpty() && canNotify(applicationContext)) {
            val manager = NotificationManagerCompat.from(applicationContext)
            fresh.take(5).forEach { notification ->
                val target = notification.payload?.let { payload ->
                    payload["url"]?.jsonPrimitive?.content
                        ?: payload["songId"]?.jsonPrimitive?.content?.let { "/app/songs/$it" }
                        ?: payload["setlistId"]?.jsonPrimitive?.content?.let { "/app/setlists/$it" }
                        ?: payload["eventId"]?.jsonPrimitive?.content?.let { "/app/events/$it" }
                } ?: "/app"
                val builder = builder(applicationContext, notification.id, notification.title, notification.body, target)
                RsvpRequest.from(notification.payload)?.let { RsvpReceiver.addActions(applicationContext, builder, it, notification.id, notification.title) }
                val built = builder.build()
                runCatching { manager.notify(notification.id.hashCode(), built) }
            }
        }
        val unreadIds = response.notifications.map { it.id }.toSet()
        val merged = LinkedHashSet(seenOrdered).apply { addAll(response.notifications.map { it.id }) }.toList()
        // Still-unread IDs are always kept (they come back in every response); of the rest only the newest 300.
        val kept = merged.filterNot { it in unreadIds }.takeLast(300) + merged.filter { it in unreadIds }
        prefs.edit().putString(KEY_SEEN_ORDERED, kept.joinToString("\n")).remove(KEY_SEEN).apply()
        return Result.success()
    }

    companion object {
        private const val KEY_SEEN = "seen_notifications"
        private const val KEY_SEEN_ORDERED = "seen_notifications_ordered"

        fun canNotify(context: Context): Boolean =
            Build.VERSION.SDK_INT < 33 || ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED

        /** Common look of all band notifications; a tap opens [target] in the app. */
        fun builder(context: Context, id: String, title: String, body: String, target: String): NotificationCompat.Builder {
            val intent = Intent(context, MainActivity::class.java)
                .putExtra(MainActivity.EXTRA_TARGET, target)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
            val pending = PendingIntent.getActivity(context, id.hashCode(), intent, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
            return NotificationCompat.Builder(context, BandivalApp.CHANNEL_BAND)
                .setSmallIcon(R.drawable.ic_launcher_monochrome)
                .setContentTitle(title)
                .setContentText(body)
                .setStyle(NotificationCompat.BigTextStyle().bigText(body))
                .setAutoCancel(true)
                .setContentIntent(pending)
        }

        fun schedule(context: Context) {
            val request = PeriodicWorkRequestBuilder<NotificationWorker>(15, TimeUnit.MINUTES)
                .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
                .build()
            WorkManager.getInstance(context).enqueueUniquePeriodicWork("bandival-notifications", ExistingPeriodicWorkPolicy.KEEP, request)
        }
    }
}
