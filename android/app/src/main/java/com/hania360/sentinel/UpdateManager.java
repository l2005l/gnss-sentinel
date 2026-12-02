package com.hania360.sentinel;

import android.app.Activity;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInstaller;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.provider.Settings;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.security.MessageDigest;

/**
 * In-app update: downloads the new APK from the trusted host, verifies its SHA-256, and hands it
 * to the system PackageInstaller.  The user confirms with one tap on the system dialog; the new
 * APK must be signed with the same key, so the app (and its data) is updated in place.
 */
public final class UpdateManager {
    public interface Listener { void onState(String state, int pct, String msg); }

    private static volatile boolean busy;

    private UpdateManager() { }

    /** Returns "started", "busy", "bad-url" or "need-permission". */
    public static String start(final Activity act, final String url, final String sha256, final Listener l) {
        if (busy) return "busy";
        Uri u = Uri.parse(url == null ? "" : url);
        if (!"https".equals(u.getScheme()) || !BuildConfig.ALLOWED_HOST.equalsIgnoreCase(u.getHost())) return "bad-url";
        PackageManager pm = act.getPackageManager();
        if (!pm.canRequestPackageInstalls()) {
            Intent i = new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + act.getPackageName()));
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            act.startActivity(i);
            return "need-permission";
        }
        busy = true;
        final Context ctx = act.getApplicationContext();
        new Thread(() -> {
            try {
                run(ctx, url, sha256, l);
            } catch (Exception e) {
                l.onState("error", 0, e.getClass().getSimpleName() + (e.getMessage() == null ? "" : ": " + e.getMessage()));
            } finally {
                busy = false;
            }
        }, "haniajam-update").start();
        return "started";
    }

    private static void run(Context ctx, String url, String sha256, Listener l) throws Exception {
        File f = new File(ctx.getCacheDir(), "update.apk");
        HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
        c.setConnectTimeout(15000);
        c.setReadTimeout(30000);
        c.setInstanceFollowRedirects(true);
        if (c.getResponseCode() != 200) throw new IOException("HTTP " + c.getResponseCode());
        long total = c.getContentLengthLong();
        MessageDigest md = MessageDigest.getInstance("SHA-256");
        try (InputStream in = c.getInputStream(); OutputStream out = new FileOutputStream(f)) {
            byte[] buf = new byte[16384];
            long got = 0;
            int n, last = -1;
            while ((n = in.read(buf)) > 0) {
                out.write(buf, 0, n);
                md.update(buf, 0, n);
                got += n;
                int pct = total > 0 ? (int) (got * 100 / total) : 0;
                if (pct != last) { last = pct; l.onState("downloading", pct, ""); }
            }
        }
        StringBuilder hex = new StringBuilder();
        for (byte b : md.digest()) hex.append(String.format("%02x", b));
        if (sha256 != null && !sha256.isEmpty() && !sha256.equalsIgnoreCase(hex.toString())) {
            f.delete();
            throw new IOException("checksum mismatch");
        }
        l.onState("installing", 100, "");

        PackageInstaller pi = ctx.getPackageManager().getPackageInstaller();
        PackageInstaller.SessionParams p = new PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL);
        p.setSize(f.length());
        int id = pi.createSession(p);
        try (PackageInstaller.Session s = pi.openSession(id)) {
            try (InputStream in = new FileInputStream(f); OutputStream out = s.openWrite("HaniaJam.apk", 0, f.length())) {
                byte[] buf = new byte[65536];
                int n;
                while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
                s.fsync(out);
            }
            Intent cb = new Intent(ctx, UpdateReceiver.class).setAction("com.hania360.sentinel.UPDATE_RESULT");
            PendingIntent pend = PendingIntent.getBroadcast(ctx, id, cb, PendingIntent.FLAG_MUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
            s.commit(pend.getIntentSender());
        }
    }
}
