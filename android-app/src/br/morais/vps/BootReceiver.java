package br.morais.vps;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.os.Build;

/**
 * Aparelho reiniciou (bateria acabou viajando, atualizacao do Android):
 * a VPS volta sozinha, sem precisar abrir o app. So sobe se o servidor
 * ja foi ligado alguma vez (bootstrap extraido); primeira vez e pelo app.
 */
public class BootReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context ctx, Intent intent) {
        if (intent == null || !Intent.ACTION_BOOT_COMPLETED.equals(intent.getAction())) return;
        if (!new java.io.File(Bootstrap.prefix(ctx), "bin/node").exists()) return;
        Intent i = new Intent(ctx, ServerService.class);
        if (Build.VERSION.SDK_INT >= 26) ctx.startForegroundService(i);
        else ctx.startService(i);
    }
}
