package com.hania360.sentinel;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInstaller;
import android.os.Build;

/** Receives the PackageInstaller result: asks the user to confirm, then reports back to the page. */
public class UpdateReceiver extends BroadcastReceiver {
    public static volatile UpdateManager.Listener listener;

    @Override
    @SuppressWarnings("deprecation")
    public void onReceive(Context ctx, Intent intent) {
        int status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE);
        String msg = intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE);
        UpdateManager.Listener l = listener;
        if (status == PackageInstaller.STATUS_PENDING_USER_ACTION) {
            Intent confirm = Build.VERSION.SDK_INT >= 33
                    ? intent.getParcelableExtra(Intent.EXTRA_INTENT, Intent.class)
                    : (Intent) intent.getParcelableExtra(Intent.EXTRA_INTENT);
            if (confirm != null) {
                confirm.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                ctx.startActivity(confirm);
            }
            if (l != null) l.onState("confirm", 100, "");
        } else if (status == PackageInstaller.STATUS_SUCCESS) {
            if (l != null) l.onState("done", 100, "");
        } else if (l != null) {
            l.onState("error", 0, msg == null ? "status " + status : msg);
        }
    }
}
