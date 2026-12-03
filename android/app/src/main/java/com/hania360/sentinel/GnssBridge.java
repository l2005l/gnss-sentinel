package com.hania360.sentinel;

import android.Manifest;
import android.app.Activity;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.ClipData;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.location.GnssAutomaticGainControl;
import android.location.GnssMeasurement;
import android.location.GnssMeasurementsEvent;
import android.location.GnssStatus;
import android.location.Location;
import android.location.LocationListener;
import android.location.LocationManager;
import android.hardware.Sensor;
import android.hardware.SensorEvent;
import android.hardware.SensorEventListener;
import android.hardware.SensorManager;
import android.os.Build;
import android.print.PrintAttributes;
import android.print.PrintManager;
import android.os.Handler;
import android.os.Looper;
import android.speech.tts.TextToSpeech;
import android.media.AudioAttributes;
import android.net.Uri;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;
import android.webkit.WebView;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayDeque;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;

/**
 * Exposes the phone's raw GNSS data (satellite signal strength, receiver gain, satellite fix vs
 * network fix, mock-location flag) to the web app as window.JamAndroid.
 *
 * Security: every method refuses to work unless the main frame is the trusted page (https + the
 * configured host), see {@link #setTrusted(boolean)}.  Data is pushed to the page by calling
 * window.__jamNative(snapshot) about once per second; the last readings are also kept natively so
 * the page can catch up after the app was in the background (see {@link #history(double)}).
 */
public class GnssBridge {
    private static final int HISTORY_MAX = 900;

    private final Activity activity;
    private final WebView web;
    private final LocationManager lm;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final ArrayDeque<String> history = new ArrayDeque<>();

    private volatile boolean trusted;
    private volatile boolean running;
    private volatile Location lastGps;
    private volatile Location lastNet;
    private volatile String agcJson = "[]";
    private volatile long timeOffsetMs;
    private volatile boolean timeOffsetKnown;
    private int notifId = 2000;
    private TextToSpeech tts;
    private boolean ttsReady;
    private String ttsPending;

    public GnssBridge(Activity activity, WebView web) {
        this.activity = activity;
        this.web = web;
        this.lm = (LocationManager) activity.getSystemService(Context.LOCATION_SERVICE);
    }

    /** Called by the activity when the main frame changes: only the trusted page may use the bridge. */
    public void setTrusted(boolean ok) { trusted = ok; }

    private boolean hasLocationPermission() {
        return activity.checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED;
    }

    // ------------------------------------------------------------------ JS API
    @JavascriptInterface
    public String info() {
        if (!trusted) return "forbidden";
        try {
            JSONObject o = new JSONObject();
            o.put("app", "android");
            o.put("sdk", Build.VERSION.SDK_INT);
            o.put("model", Build.MANUFACTURER + " " + Build.MODEL);
            o.put("permission", hasLocationPermission());
            o.put("agc_api", Build.VERSION.SDK_INT >= 33);
            o.put("baro", baroSensor() != null);
            android.content.pm.PackageInfo pkg = activity.getPackageManager().getPackageInfo(activity.getPackageName(), 0);
            o.put("versionName", pkg.versionName);
            o.put("versionCode", Build.VERSION.SDK_INT >= 28 ? pkg.getLongVersionCode() : pkg.versionCode);
            o.put("canInstall", activity.getPackageManager().canRequestPackageInstalls());
            if (Build.VERSION.SDK_INT >= 28) o.put("gnss_year", lm.getGnssYearOfHardware());
            if (Build.VERSION.SDK_INT >= 31) {
                o.put("measurements", lm.getGnssCapabilities().hasMeasurements());
            }
            return o.toString();
        } catch (Exception e) {
            return "{\"app\":\"android\",\"error\":\"" + e.getClass().getSimpleName() + "\"}";
        }
    }

    /** Starts listening. Returns "ok", "no-permission" or "error:...". */
    @JavascriptInterface
    public String start() {
        if (!trusted) return "forbidden";
        if (!hasLocationPermission()) return "no-permission";
        if (running) return "ok";
        final String[] result = {"ok"};
        final Object lock = new Object();
        activity.runOnUiThread(() -> {
            try {
                startInternal();
            } catch (SecurityException e) {
                result[0] = "no-permission";
            } catch (Exception e) {
                result[0] = "error:" + e.getClass().getSimpleName();
            }
            synchronized (lock) { lock.notifyAll(); }
        });
        synchronized (lock) {
            try { lock.wait(2000); } catch (InterruptedException ignored) { }
        }
        return result[0];
    }

    @JavascriptInterface
    public void stop() {
        if (!trusted) return;
        activity.runOnUiThread(this::stopInternal);
    }

    /** Snapshots recorded after {@code sinceMs} (epoch ms), as a JSON array. */
    @JavascriptInterface
    public String history(double sinceMs) {
        if (!trusted) return "[]";
        StringBuilder sb = new StringBuilder("[");
        synchronized (history) {
            boolean first = true;
            for (String s : history) {
                int i = s.indexOf("\"t\":");
                long t = 0;
                if (i >= 0) {
                    int j = i + 4, k = j;
                    while (k < s.length() && Character.isDigit(s.charAt(k))) k++;
                    try { t = Long.parseLong(s.substring(j, k)); } catch (NumberFormatException ignored) { }
                }
                if (t > sinceMs) {
                    if (!first) sb.append(',');
                    sb.append(s);
                    first = false;
                }
            }
        }
        return sb.append(']').toString();
    }

    /**
     * In-app update: downloads the APK (trusted host only), verifies the SHA-256 and opens the system
     * install dialog. Progress is reported to window.__jamUpdate({state,pct,msg}).
     * Returns "started", "busy", "bad-url", "need-permission" or "forbidden".
     */
    @JavascriptInterface
    public String installUpdate(String url, String sha256) {
        if (!trusted) return "forbidden";
        UpdateManager.Listener l = (state, pct, msg) -> {
            try {
                JSONObject o = new JSONObject();
                o.put("state", state);
                o.put("pct", pct);
                o.put("msg", msg == null ? "" : msg);
                final String js = "window.__jamUpdate&&window.__jamUpdate(" + o + ")";
                main.post(() -> web.evaluateJavascript(js, null));
            } catch (Exception ignored) { }
        };
        UpdateReceiver.listener = l;
        return UpdateManager.start(activity, url, sha256, l);
    }

    @JavascriptInterface
    public void keepScreenOn(boolean on) {
        if (!trusted) return;
        activity.runOnUiThread(() -> {
            if (on) activity.getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            else activity.getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        });
    }

    /** Keeps the process alive in the background with an ongoing notification (foreground service). */
    @JavascriptInterface
    public void watchService(boolean on, String text) {
        if (!trusted) return;
        try {
            if (on) GnssWatchService.start(activity.getApplicationContext(), text == null ? "" : text);
            else GnssWatchService.stop(activity.getApplicationContext());
        } catch (Exception ignored) { }
    }

    /** Shows a high-priority alert notification (needs the notifications permission on Android 13+). */
    @JavascriptInterface
    public void notify(String title, String text) {
        if (!trusted) return;
        try {
            if (Build.VERSION.SDK_INT >= 33
                    && activity.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) return;
            NotificationManager nm = (NotificationManager) activity.getSystemService(Context.NOTIFICATION_SERVICE);
            NotificationChannel ch = new NotificationChannel("jam_alerts", "התראות שיבוש והטעיה", NotificationManager.IMPORTANCE_HIGH);
            nm.createNotificationChannel(ch);
            Intent open = new Intent(activity, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP);
            PendingIntent pi = PendingIntent.getActivity(activity, 0, open, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
            Notification n = new Notification.Builder(activity, "jam_alerts")
                    .setSmallIcon(android.R.drawable.ic_dialog_alert)
                    .setContentTitle(title == null ? "" : title)
                    .setContentText(text == null ? "" : text)
                    .setStyle(new Notification.BigTextStyle().bigText(text == null ? "" : text))
                    .setContentIntent(pi).setAutoCancel(true).build();
            nm.notify(notifId++, n);
        } catch (Exception ignored) { }
    }

    /**
     * Alert notification with the app's own sound, which also plays with the screen off.
     * style: "classic" (the double beep of the first Sentinel app) or "chime" (soft jingle).
     */
    @JavascriptInterface
    public void notifyStyled(String title, String text, String style) {
        if (!trusted) return;
        try {
            if (Build.VERSION.SDK_INT >= 33
                    && activity.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) return;
            boolean chime = "chime".equals(style);
            String channelId = chime ? "jam_alerts_chime" : "jam_alerts_classic";
            int rawId = activity.getResources().getIdentifier(chime ? "jam_chime" : "jam_classic", "raw", activity.getPackageName());
            NotificationManager nm = (NotificationManager) activity.getSystemService(Context.NOTIFICATION_SERVICE);
            NotificationChannel ch = new NotificationChannel(channelId, chime ? "התראות (צליל ג'אם)" : "התראות (צליל קלאסי)", NotificationManager.IMPORTANCE_HIGH);
            if (rawId != 0) {
                ch.setSound(Uri.parse("android.resource://" + activity.getPackageName() + "/" + rawId),
                        new AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_NOTIFICATION).setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION).build());
            }
            ch.enableVibration(true);
            ch.setVibrationPattern(new long[]{0, 220, 120, 220, 120, 360});
            nm.createNotificationChannel(ch);
            Intent open = new Intent(activity, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP);
            PendingIntent pi = PendingIntent.getActivity(activity, 0, open, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
            Notification n = new Notification.Builder(activity, channelId)
                    .setSmallIcon(android.R.drawable.ic_dialog_alert)
                    .setContentTitle(title == null ? "" : title)
                    .setContentText(text == null ? "" : text)
                    .setStyle(new Notification.BigTextStyle().bigText(text == null ? "" : text))
                    .setContentIntent(pi).setAutoCancel(true).build();
            nm.notify(notifId++, n);
        } catch (Exception ignored) { }
    }

    /** Opens the system share sheet (WhatsApp, Telegram, mail, ...) with a text. */
    @JavascriptInterface
    public void shareText(String title, String text) {
        if (!trusted) return;
        activity.runOnUiThread(() -> {
            try {
                Intent send = new Intent(Intent.ACTION_SEND).setType("text/plain");
                send.putExtra(Intent.EXTRA_SUBJECT, title == null ? "" : title);
                send.putExtra(Intent.EXTRA_TEXT, text == null ? "" : text);
                activity.startActivity(Intent.createChooser(send, title == null ? "שיתוף" : title));
            } catch (Exception ignored) { }
        });
    }

    /** Shares a small text file (JSON/CSV) through the system share sheet. Returns "ok" or an error. */
    @JavascriptInterface
    public String shareFile(String name, String mime, String content) {
        if (!trusted) return "forbidden";
        try {
            String safe = (name == null ? "file.txt" : name).replaceAll("[^A-Za-z0-9._-]", "_");
            if (content == null || content.length() > 5_000_000) return "too-big";
            File f = new File(ShareProvider.dir(activity), safe);
            try (FileOutputStream out = new FileOutputStream(f)) { out.write(content.getBytes(StandardCharsets.UTF_8)); }
            final Uri uri = Uri.parse("content://" + ShareProvider.authority(activity) + "/" + safe);
            final String type = mime == null || mime.isEmpty() ? "application/octet-stream" : mime;
            activity.runOnUiThread(() -> {
                try {
                    Intent send = new Intent(Intent.ACTION_SEND).setType(type);
                    send.putExtra(Intent.EXTRA_STREAM, uri);
                    send.putExtra(Intent.EXTRA_SUBJECT, safe);
                    send.setClipData(ClipData.newRawUri(safe, uri));
                    send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                    activity.startActivity(Intent.createChooser(send, safe));
                } catch (Exception ignored) { }
            });
            return "ok";
        } catch (Exception e) {
            return "error:" + e.getClass().getSimpleName();
        }
    }

    /** Shares a PNG image (base64) through the system share sheet. */
    @JavascriptInterface
    public String shareImage(String name, String b64) {
        if (!trusted) return "forbidden";
        try {
            String safe = (name == null ? "image.png" : name).replaceAll("[^A-Za-z0-9._-]", "_");
            if (!safe.endsWith(".png")) safe += ".png";
            if (b64 == null || b64.length() > 8_000_000) return "too-big";
            byte[] data = android.util.Base64.decode(b64, android.util.Base64.DEFAULT);
            File f = new File(ShareProvider.dir(activity), safe);
            try (FileOutputStream out = new FileOutputStream(f)) { out.write(data); }
            final Uri uri = Uri.parse("content://" + ShareProvider.authority(activity) + "/" + safe);
            final String fname = safe;
            activity.runOnUiThread(() -> {
                try {
                    Intent send = new Intent(Intent.ACTION_SEND).setType("image/png");
                    send.putExtra(Intent.EXTRA_STREAM, uri);
                    send.setClipData(ClipData.newRawUri(fname, uri));
                    send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                    activity.startActivity(Intent.createChooser(send, "HaniaJam"));
                } catch (Exception ignored) { }
            });
            return "ok";
        } catch (Exception e) {
            return "error:" + e.getClass().getSimpleName();
        }
    }

    /** Opens the system print dialog for the current page (print or "Save as PDF"). */
    @JavascriptInterface
    public void printPage(String jobName) {
        if (!trusted) return;
        activity.runOnUiThread(() -> {
            try {
                PrintManager pm = (PrintManager) activity.getSystemService(Context.PRINT_SERVICE);
                String name = jobName == null || jobName.isEmpty() ? "HaniaJam" : jobName;
                pm.print(name, web.createPrintDocumentAdapter(name), new PrintAttributes.Builder().build());
            } catch (Exception ignored) { }
        });
    }

    /** Speaks a short text with the phone's text-to-speech (Hebrew when available). */
    @JavascriptInterface
    public void speak(String text) {
        if (!trusted || text == null || text.isEmpty()) return;
        activity.runOnUiThread(() -> {
            if (tts == null) {
                ttsPending = text;
                tts = new TextToSpeech(activity.getApplicationContext(), status -> {
                    if (status != TextToSpeech.SUCCESS) return;
                    int r = tts.setLanguage(new Locale("he", "IL"));
                    if (r == TextToSpeech.LANG_MISSING_DATA || r == TextToSpeech.LANG_NOT_SUPPORTED) tts.setLanguage(Locale.getDefault());
                    ttsReady = true;
                    if (ttsPending != null) { tts.speak(ttsPending, TextToSpeech.QUEUE_FLUSH, null, "jam-speak"); ttsPending = null; }
                });
            } else if (ttsReady) {
                tts.speak(text, TextToSpeech.QUEUE_FLUSH, null, "jam-speak");
            } else {
                ttsPending = text;
            }
        });
    }

    public void shutdown() {
        if (tts != null) { tts.stop(); tts.shutdown(); tts = null; ttsReady = false; }
    }

    // --------------------------------------------------------------- receivers
    private final LocationListener gpsListener = new LocationListener() {
        @Override public void onLocationChanged(Location l) {
            lastGps = l;
            timeOffsetMs = l.getTime() - System.currentTimeMillis();
            timeOffsetKnown = true;
        }
        @Override public void onProviderEnabled(String p) { }
        @Override public void onProviderDisabled(String p) { }
    };
    private final LocationListener netListener = new LocationListener() {
        @Override public void onLocationChanged(Location l) { lastNet = l; }
        @Override public void onProviderEnabled(String p) { }
        @Override public void onProviderDisabled(String p) { }
    };
    private final GnssStatus.Callback statusCallback = new GnssStatus.Callback() {
        @Override public void onSatelliteStatusChanged(GnssStatus status) { snapshot(status); }
    };
    private final GnssMeasurementsEvent.Callback measCallback = new GnssMeasurementsEvent.Callback() {
        @Override public void onGnssMeasurementsReceived(GnssMeasurementsEvent event) { readAgc(event); }
    };

    // barometer (optional): used by the report to compare GPS altitude with real pressure changes
    private volatile float lastBaro = Float.NaN;
    private final SensorEventListener baroListener = new SensorEventListener() {
        @Override public void onSensorChanged(SensorEvent e) { if (e.values.length > 0) lastBaro = e.values[0]; }
        @Override public void onAccuracyChanged(Sensor s, int a) { }
    };
    private Sensor baroSensor() {
        try { SensorManager sm = (SensorManager) activity.getSystemService(Context.SENSOR_SERVICE); return sm == null ? null : sm.getDefaultSensor(Sensor.TYPE_PRESSURE); }
        catch (Exception e) { return null; }
    }

    @SuppressWarnings("deprecation")
    private void startInternal() {
        if (running) return;
        try {
            Sensor bs = baroSensor();
            if (bs != null) ((SensorManager) activity.getSystemService(Context.SENSOR_SERVICE)).registerListener(baroListener, bs, SensorManager.SENSOR_DELAY_NORMAL, main);
        } catch (Exception ignored) { }
        if (Build.VERSION.SDK_INT >= 30) {
            lm.registerGnssStatusCallback(activity.getMainExecutor(), statusCallback);
        } else {
            lm.registerGnssStatusCallback(statusCallback, main);
        }
        if (lm.isProviderEnabled(LocationManager.GPS_PROVIDER)) {
            lm.requestLocationUpdates(LocationManager.GPS_PROVIDER, 1000L, 0f, gpsListener);
        }
        if (lm.isProviderEnabled(LocationManager.NETWORK_PROVIDER)) {
            lm.requestLocationUpdates(LocationManager.NETWORK_PROVIDER, 10000L, 0f, netListener);
            Location known = lm.getLastKnownLocation(LocationManager.NETWORK_PROVIDER);
            if (known != null && System.currentTimeMillis() - known.getTime() < 10 * 60 * 1000L) lastNet = known;
        }
        try {
            if (Build.VERSION.SDK_INT >= 30) lm.registerGnssMeasurementsCallback(activity.getMainExecutor(), measCallback);
            else lm.registerGnssMeasurementsCallback(measCallback, main);
        } catch (Exception ignored) { /* measurements not supported on this device */ }
        running = true;
    }

    private void stopInternal() {
        if (!running) return;
        try { ((SensorManager) activity.getSystemService(Context.SENSOR_SERVICE)).unregisterListener(baroListener); } catch (Exception ignored) { }
        lastBaro = Float.NaN;
        try { lm.unregisterGnssStatusCallback(statusCallback); } catch (Exception ignored) { }
        try { lm.removeUpdates(gpsListener); } catch (Exception ignored) { }
        try { lm.removeUpdates(netListener); } catch (Exception ignored) { }
        try { lm.unregisterGnssMeasurementsCallback(measCallback); } catch (Exception ignored) { }
        running = false;
    }

    // ----------------------------------------------------------------- snapshot
    private void snapshot(GnssStatus status) {
        try {
            JSONObject root = new JSONObject();
            JSONArray sats = new JSONArray();
            int used = 0;
            for (int i = 0; i < status.getSatelliteCount(); i++) {
                JSONObject s = new JSONObject();
                boolean inFix = status.usedInFix(i);
                if (inFix) used++;
                s.put("c", constellation(status.getConstellationType(i)));
                s.put("id", status.getSvid(i));
                s.put("cn0", round1(status.getCn0DbHz(i)));
                s.put("el", round1(status.getElevationDegrees(i)));
                s.put("az", round1(status.getAzimuthDegrees(i)));
                s.put("u", inFix ? 1 : 0);
                if (status.hasCarrierFrequencyHz(i)) s.put("f", round1(status.getCarrierFrequencyHz(i) / 1e6f));
                sats.put(s);
            }
            root.put("t", System.currentTimeMillis());
            root.put("vis", status.getSatelliteCount());
            root.put("used", used);
            root.put("sats", sats);
            Location g = lastGps, n = lastNet;
            if (g != null) root.put("gps", loc(g));
            if (n != null) root.put("net", loc(n));
            if (timeOffsetKnown) root.put("toff", timeOffsetMs);
            root.put("agc", new JSONArray(agcJson));
            float bp = lastBaro; if (!Float.isNaN(bp)) root.put("baro", Math.round(bp * 100f) / 100f);
            String json = root.toString();
            synchronized (history) {
                history.addLast(json);
                while (history.size() > HISTORY_MAX) history.removeFirst();
            }
            if (trusted) {
                main.post(() -> web.evaluateJavascript("window.__jamNative&&window.__jamNative(" + json + ")", null));
            }
        } catch (Exception ignored) { }
    }

    private JSONObject loc(Location l) throws Exception {
        JSONObject o = new JSONObject();
        o.put("lat", l.getLatitude());
        o.put("lon", l.getLongitude());
        o.put("time", l.getTime());
        if (l.hasAccuracy()) o.put("acc", round1(l.getAccuracy()));
        if (l.hasSpeed()) o.put("spd", round1(l.getSpeed()));
        if (l.hasAltitude()) o.put("alt", round1((float) l.getAltitude()));
        o.put("prov", l.getProvider());
        o.put("mock", Build.VERSION.SDK_INT >= 31 ? l.isMock() : l.isFromMockProvider());
        return o;
    }

    /** Receiver gain per constellation and band; it drops when a jammer floods the band. */
    @SuppressWarnings("deprecation")
    private void readAgc(GnssMeasurementsEvent event) {
        try {
            JSONArray out = new JSONArray();
            if (Build.VERSION.SDK_INT >= 33) {
                for (GnssAutomaticGainControl a : event.getGnssAutomaticGainControls()) {
                    JSONObject o = new JSONObject();
                    o.put("c", constellation(a.getConstellationType()));
                    o.put("f", Math.round(a.getCarrierFrequencyHz() / 1e5) / 10.0);
                    o.put("db", Math.round(a.getLevelDb() * 10.0) / 10.0);
                    out.put(o);
                }
            }
            if (out.length() == 0) {
                Map<String, double[]> sums = new HashMap<>();
                for (GnssMeasurement m : event.getMeasurements()) {
                    if (!m.hasAutomaticGainControlLevelDb()) continue;
                    double mhz = m.hasCarrierFrequencyHz() ? Math.round(m.getCarrierFrequencyHz() / 1e6) : 0;
                    String key = constellation(m.getConstellationType()) + "|" + mhz;
                    double[] acc = sums.get(key);
                    if (acc == null) { acc = new double[2]; sums.put(key, acc); }
                    acc[0] += m.getAutomaticGainControlLevelDb();
                    acc[1] += 1;
                }
                for (Map.Entry<String, double[]> e : sums.entrySet()) {
                    String[] p = e.getKey().split("\\|");
                    JSONObject o = new JSONObject();
                    o.put("c", p[0]);
                    o.put("f", Double.parseDouble(p[1]));
                    o.put("db", Math.round(e.getValue()[0] / e.getValue()[1] * 10.0) / 10.0);
                    out.put(o);
                }
            }
            agcJson = out.toString();
        } catch (Exception ignored) { }
    }

    private static double round1(float v) { return Math.round(v * 10f) / 10.0; }

    private static String constellation(int type) {
        switch (type) {
            case GnssStatus.CONSTELLATION_GPS: return "GPS";
            case GnssStatus.CONSTELLATION_GALILEO: return "Galileo";
            case GnssStatus.CONSTELLATION_GLONASS: return "GLONASS";
            case GnssStatus.CONSTELLATION_BEIDOU: return "BeiDou";
            case GnssStatus.CONSTELLATION_SBAS: return "SBAS";
            case GnssStatus.CONSTELLATION_QZSS: return "QZSS";
            case GnssStatus.CONSTELLATION_IRNSS: return "NavIC";
            default: return "other";
        }
    }
}
