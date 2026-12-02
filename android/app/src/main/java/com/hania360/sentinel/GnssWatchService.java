package com.hania360.sentinel;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;

/**
 * Foreground service (type "location") that keeps the app process alive while GNSS monitoring is
 * on, so the signal readings keep being recorded when the screen is off or the app is in the
 * background.  It only shows an ongoing notification; the readings themselves are collected by
 * {@link GnssBridge}.
 */
public class GnssWatchService extends Service {
    static final String CHANNEL_ID = "jam_watch";
    static final String EXTRA_TEXT = "text";
    private static final int NOTIFICATION_ID = 1001;

    public static void start(Context ctx, String text) {
        Intent i = new Intent(ctx, GnssWatchService.class).putExtra(EXTRA_TEXT, text);
        ctx.startForegroundService(i);
    }

    public static void stop(Context ctx) {
        ctx.stopService(new Intent(ctx, GnssWatchService.class));
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String text = intent == null ? "" : intent.getStringExtra(EXTRA_TEXT);
        if (text == null || text.isEmpty()) text = "ניטור שיבוש והטעיית GPS פעיל";
        NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        nm.createNotificationChannel(new NotificationChannel(CHANNEL_ID, "ניטור GPS ברקע", NotificationManager.IMPORTANCE_LOW));
        Intent open = new Intent(this, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent pi = PendingIntent.getActivity(this, 0, open, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        Notification n = new Notification.Builder(this, CHANNEL_ID)
                .setSmallIcon(android.R.drawable.ic_menu_mylocation)
                .setContentTitle("GNSS Sentinel")
                .setContentText(text)
                .setOngoing(true)
                .setContentIntent(pi)
                .build();
        try {
            if (Build.VERSION.SDK_INT >= 29) startForeground(NOTIFICATION_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION);
            else startForeground(NOTIFICATION_ID, n);
        } catch (Exception e) {
            // Not allowed to run in the foreground right now (e.g. missing permission): monitoring pauses in the background.
            stopSelf();
        }
        return START_NOT_STICKY;
    }

    @Override
    public IBinder onBind(Intent intent) { return null; }
}
