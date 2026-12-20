package app.agentrun

import android.app.Activity
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.service.quicksettings.Tile
import android.service.quicksettings.TileService

private fun panelIntent(ctx: Context) = Intent(ctx, VoicePanelActivity::class.java)
    .putExtra(VoicePanelActivity.EXTRA_SOURCE, "lock_screen")
    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)

/** Quick Settings tile. Works from the lock screen: the panel shows over the keyguard, no unlock needed. */
class TellDotTile : TileService() {
    override fun onStartListening() {
        qsTile?.apply {
            state = Tile.STATE_ACTIVE
            label = "Tell Dot"
            updateTile()
        }
    }

    override fun onClick() {
        val i = panelIntent(this)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            startActivityAndCollapse(PendingIntent.getActivity(this, 0, i, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT))
        } else {
            startCollapsedLegacy(i)
        }
    }
}

@Suppress("DEPRECATION")
@android.annotation.SuppressLint("StartActivityAndCollapseDeprecated")
private fun TileService.startCollapsedLegacy(i: Intent) = startActivityAndCollapse(i)

/**
 * Separate "Tell Dot" launcher entry and app shortcut, so it can be picked as a lock screen shortcut on
 * phones that allow any app there. Opens the voice panel and gets out of the way.
 */
class TellDotActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setShowWhenLocked(true)
        startActivity(panelIntent(this))
        finish()
    }
}
