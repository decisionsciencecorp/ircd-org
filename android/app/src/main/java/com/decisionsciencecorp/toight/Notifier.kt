package com.decisionsciencecorp.toight

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat

/** Native notifications for pushes, with a tap that opens the conversation. */
object Notifier {
    const val CHANNEL_ID = "messages"

    fun ensureChannel(context: Context) {
        val nm = context.getSystemService(NotificationManager::class.java) ?: return
        if (nm.getNotificationChannel(CHANNEL_ID) != null) return
        val ch = NotificationChannel(
            CHANNEL_ID,
            context.getString(R.string.channel_messages),
            NotificationManager.IMPORTANCE_HIGH,
        )
        ch.description = context.getString(R.string.channel_messages_description)
        nm.createNotificationChannel(ch)
    }

    /** The intent a tap sends: [MainActivity] with the conversation and message, if any. */
    fun openIntent(context: Context, conv: String?, msgid: String? = null, root: String? = null): Intent =
        Intent(context, MainActivity::class.java).apply {
            if (conv != null) {
                action = DeepLink.ACTION_OPEN_CONVERSATION
                putExtra(DeepLink.EXTRA_CONV, conv)
                if (msgid != null) putExtra(DeepLink.EXTRA_MSGID, msgid)
                if (root != null) putExtra(DeepLink.EXTRA_ROOT, root)
            } else {
                action = Intent.ACTION_MAIN
            }
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
        }

    fun show(context: Context, p: PushPayload) {
        if (Build.VERSION.SDK_INT >= 33 &&
            ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) !=
            PackageManager.PERMISSION_GRANTED
        ) {
            return
        }
        ensureChannel(context)
        val tap = PendingIntent.getActivity(
            context,
            p.tag.hashCode(),
            openIntent(context, p.conv, p.msgid, p.root),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val n = NotificationCompat.Builder(context, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(p.title)
            .setContentText(p.text)
            .setStyle(NotificationCompat.BigTextStyle().bigText(p.text))
            .setCategory(
                if (p.isReminder) NotificationCompat.CATEGORY_REMINDER else NotificationCompat.CATEGORY_MESSAGE,
            )
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setAutoCancel(true)
            .setOnlyAlertOnce(false)
            .setContentIntent(tap)
            .build()
        try {
            NotificationManagerCompat.from(context).notify(p.tag, NOTIFICATION_ID, n)
        } catch (e: SecurityException) {
            // permission revoked between the check and the call
        }
    }

    /** One id; the tag (per conversation) tells notifications apart. */
    private const val NOTIFICATION_ID = 1
}
