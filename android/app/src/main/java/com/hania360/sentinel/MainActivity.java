package com.hania360.sentinel;

import android.Manifest;
import android.app.Activity;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.view.ViewGroup;
import android.view.WindowInsets;
import android.webkit.GeolocationPermissions;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;

import java.util.ArrayList;
import java.util.List;

/**
 * Thin native shell around the HaniaJam web app (https://jam.hania360.com).  The web app is
 * always the latest version; this shell adds access to raw GNSS data through {@link GnssBridge}.
 */
public class MainActivity extends Activity {
    private static final int REQ_PERMISSIONS = 7;

    private WebView web;
    private GnssBridge bridge;

    private static boolean isTrusted(Uri u) {
        return u != null && "https".equals(u.getScheme()) && BuildConfig.ALLOWED_HOST.equalsIgnoreCase(u.getHost());
    }

    private String pendingAction;

    private void readAction(Intent i) {
        if (i != null && i.getStringExtra("jam_action") != null) { pendingAction = i.getStringExtra("jam_action"); i.removeExtra("jam_action"); }
    }

    private void runPendingAction() {
        if (pendingAction == null) return;
        final String a = pendingAction.replaceAll("[^a-z]", ""); pendingAction = null;
        web.postDelayed(() -> web.evaluateJavascript("window.__jamAction&&window.__jamAction('" + a + "')", null), 1200);
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent); setIntent(intent); readAction(intent);
        if (web != null && web.getProgress() == 100) runPendingAction();
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        readAction(getIntent());
        getWindow().setStatusBarColor(Color.parseColor("#06070A"));
        getWindow().setNavigationBarColor(Color.parseColor("#06070A"));

        web = new WebView(this);
        web.setBackgroundColor(Color.parseColor("#06070A"));
        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(Color.parseColor("#06070A"));
        root.addView(web, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        // Android 15 draws apps edge-to-edge: keep the page clear of the status bar, navigation bar and cutout.
        root.setOnApplyWindowInsetsListener((v, insets) -> {
            int l, t, r, b;
            if (Build.VERSION.SDK_INT >= 30) {
                android.graphics.Insets i = insets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout());
                l = i.left; t = i.top; r = i.right; b = i.bottom;
            } else {
                l = insets.getSystemWindowInsetLeft(); t = insets.getSystemWindowInsetTop();
                r = insets.getSystemWindowInsetRight(); b = insets.getSystemWindowInsetBottom();
            }
            v.setPadding(l, t, r, b);
            return Build.VERSION.SDK_INT >= 30 ? WindowInsets.CONSUMED : insets.consumeSystemWindowInsets();
        });
        setContentView(root);

        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setGeolocationEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        s.setAllowContentAccess(false);
        s.setAllowFileAccessFromFileURLs(false);
        s.setAllowUniversalAccessFromFileURLs(false);
        s.setUserAgentString(s.getUserAgentString() + " HaniaJamAndroid/" + BuildConfig.VERSION_NAME);

        bridge = new GnssBridge(this, web);
        web.addJavascriptInterface(bridge, "JamAndroid");

        web.setWebViewClient(new WebViewClient() {
            @Override public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest r) {
                Uri u = r.getUrl();
                if (isTrusted(u) || "file".equals(u.getScheme())) return false;
                try { startActivity(new Intent(Intent.ACTION_VIEW, u)); } catch (Exception ignored) { }
                return true;
            }
            @Override public void onPageStarted(WebView v, String url, android.graphics.Bitmap icon) {
                bridge.setTrusted(isTrusted(Uri.parse(url)));
            }
            @Override public void onPageFinished(WebView v, String url) {
                bridge.setTrusted(isTrusted(Uri.parse(url)));
                if (isTrusted(Uri.parse(url))) runPendingAction();
            }
            @Override public void onReceivedError(WebView v, WebResourceRequest r, WebResourceError e) {
                if (r.isForMainFrame()) {
                    bridge.setTrusted(false);
                    v.loadUrl("file:///android_asset/offline.html");
                }
            }
        });
        web.setWebChromeClient(new WebChromeClient() {
            @Override public void onGeolocationPermissionsShowPrompt(String origin, GeolocationPermissions.Callback cb) {
                boolean ok = isTrusted(Uri.parse(origin))
                        && checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED;
                cb.invoke(origin, ok, false);
            }
        });

        // File downloads (e.g. the APK link in the help tab) are handed to the system browser.
        web.setDownloadListener((url, userAgent, contentDisposition, mime, length) -> {
            if (url == null || url.startsWith("blob:") || url.startsWith("data:")) return; // handled by the share bridge instead
            try { startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(url))); } catch (Exception ignored) { }
        });

        requestPermissionsIfNeeded();
        web.loadUrl(BuildConfig.START_URL);
    }

    private void requestPermissionsIfNeeded() {
        List<String> need = new ArrayList<>();
        if (checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) != PackageManager.PERMISSION_GRANTED) {
            need.add(Manifest.permission.ACCESS_FINE_LOCATION);
            need.add(Manifest.permission.ACCESS_COARSE_LOCATION);
        }
        if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            need.add(Manifest.permission.POST_NOTIFICATIONS);
        }
        if (!need.isEmpty()) requestPermissions(need.toArray(new String[0]), REQ_PERMISSIONS);
    }

    @Override
    public void onRequestPermissionsResult(int code, String[] perms, int[] results) {
        super.onRequestPermissionsResult(code, perms, results);
        if (code == REQ_PERMISSIONS && web != null) {
            // Let the page know it can try again (it reloads the capability info).
            web.evaluateJavascript("window.__jamPermChanged&&window.__jamPermChanged()", null);
        }
    }

    @Override
    public void onBackPressed() {
        if (web != null && web.canGoBack()) web.goBack();
        else super.onBackPressed();
    }

    @Override
    protected void onDestroy() {
        if (bridge != null) { bridge.stop(); bridge.shutdown(); }
        if (web != null) { web.removeJavascriptInterface("JamAndroid"); web.destroy(); }
        super.onDestroy();
    }
}
