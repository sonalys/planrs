package app.planrs.android.widget

import android.app.Activity
import android.appwidget.AppWidgetManager
import android.content.Intent
import android.os.Build
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Slider
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.dynamicDarkColorScheme
import androidx.compose.material3.dynamicLightColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.launch
import kotlin.math.roundToInt

class WidgetConfigureActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        setResult(Activity.RESULT_CANCELED)

        val appWidgetId = intent?.extras?.getInt(
            AppWidgetManager.EXTRA_APPWIDGET_ID,
            AppWidgetManager.INVALID_APPWIDGET_ID
        ) ?: AppWidgetManager.INVALID_APPWIDGET_ID

        if (appWidgetId == AppWidgetManager.INVALID_APPWIDGET_ID) {
            finish()
            return
        }

        val isPinnedPages = try {
            AppWidgetManager.getInstance(this)
                .getAppWidgetInfo(appWidgetId)
                ?.provider
                ?.className
                ?.contains("PinnedPages") == true
        } catch (_: Exception) {
            false
        }
        val defaultRadius = if (isPinnedPages) {
            WidgetThemeStore.DEFAULT_PINNED_CORNER_RADIUS_DP
        } else {
            WidgetThemeStore.DEFAULT_CORNER_RADIUS_DP
        }
        val initialConfig = WidgetThemeStore.readConfig(this, appWidgetId, defaultRadius)
        val appTheme = WidgetThemeStore.readAppTheme(this)

        setContent {
            val darkTheme = isSystemInDarkTheme()
            val colors = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                if (darkTheme) dynamicDarkColorScheme(this) else dynamicLightColorScheme(this)
            } else {
                if (darkTheme) darkColorScheme() else lightColorScheme()
            }
            MaterialTheme(colorScheme = colors) {
                WidgetConfigureScreen(
                    initialConfig = initialConfig,
                    appTheme = appTheme,
                    isPinnedPages = isPinnedPages,
                    onCancel = {
                        setResult(Activity.RESULT_CANCELED)
                        finish()
                    },
                    onSave = { config ->
                        WidgetThemeStore.saveConfig(this, appWidgetId, config)
                        WidgetSnapshotStore.refreshAllWidgets(this)
                        val resultValue = Intent().putExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, appWidgetId)
                        setResult(Activity.RESULT_OK, resultValue)
                        finish()
                    }
                )
            }
        }
    }
}

@Composable
private fun WidgetConfigureScreen(
    initialConfig: WidgetThemeConfig,
    appTheme: AppWidgetTheme?,
    isPinnedPages: Boolean,
    onCancel: () -> Unit,
    onSave: suspend (WidgetThemeConfig) -> Unit
) {
    val scope = rememberCoroutineScope()
    var followAppTheme by remember { mutableStateOf(initialConfig.followAppTheme) }
    var appearance by remember { mutableStateOf(initialConfig.appearance) }
    var cornerRadiusDp by remember {
        mutableStateOf(WidgetThemeStore.clampCornerRadiusDp(initialConfig.cornerRadiusDp))
    }
    var saving by remember { mutableStateOf(false) }

    val currentConfig = WidgetThemeConfig(
        followAppTheme = followAppTheme,
        appearance = appearance,
        cornerRadiusDp = cornerRadiusDp
    )
    val resolved = remember(currentConfig, appTheme) {
        WidgetThemeStore.resolveTheme(currentConfig, appTheme)
    }
    val systemDark = isSystemInDarkTheme()
    val themeName = appTheme?.name?.takeIf { it.isNotBlank() } ?: "Default"

    Scaffold { padding ->
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(padding)
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 20.dp, vertical = 20.dp)
        ) {
            Text(
                text = "Widget appearance",
                style = MaterialTheme.typography.headlineSmall,
                fontWeight = FontWeight.SemiBold
            )
            Spacer(modifier = Modifier.height(4.dp))
            Text(
                text = "Choose whether this widget matches your planrs theme or uses a custom light or dark style.",
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant
            )
            Spacer(modifier = Modifier.height(18.dp))

            WidgetThemePreviewCard(
                resolved = resolved,
                systemDark = systemDark,
                isPinnedPages = isPinnedPages,
                cornerRadiusDp = cornerRadiusDp
            )

            Spacer(modifier = Modifier.height(20.dp))

            Card(
                modifier = Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(16.dp),
                colors = CardDefaults.cardColors(
                    containerColor = MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.45f)
                )
            ) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clickable { followAppTheme = !followAppTheme }
                        .padding(horizontal = 16.dp, vertical = 14.dp),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    Column(modifier = Modifier.weight(1f)) {
                        Text(
                            text = "Follow planrs theme",
                            style = MaterialTheme.typography.titleMedium,
                            fontWeight = FontWeight.Medium
                        )
                        Spacer(modifier = Modifier.height(2.dp))
                        Text(
                            text = if (followAppTheme) {
                                "Using your \"$themeName\" planrs theme colors"
                            } else {
                                "Using standard Android widget colors"
                            },
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant
                        )
                    }
                    Spacer(modifier = Modifier.width(12.dp))
                    Switch(
                        checked = followAppTheme,
                        onCheckedChange = { followAppTheme = it }
                    )
                }
            }

            Spacer(modifier = Modifier.height(14.dp))

            Card(
                modifier = Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(16.dp),
                colors = CardDefaults.cardColors(
                    containerColor = MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.45f)
                )
            ) {
                Column(modifier = Modifier.fillMaxWidth()) {
                    Text(
                        text = "Color mode",
                        style = MaterialTheme.typography.labelLarge,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.padding(start = 16.dp, top = 14.dp, end = 16.dp, bottom = 6.dp)
                    )
                    val autoSubtitle = if (followAppTheme) {
                        when (appTheme?.lockedScheme ?: appTheme?.preference) {
                            "dark" -> "Follows planrs (Dark)"
                            "light" -> "Follows planrs (Light)"
                            else -> "Follows planrs and system light/dark mode"
                        }
                    } else {
                        "Follows Android system light/dark mode"
                    }
                    AppearanceRadioRow(
                        title = "Auto",
                        subtitle = autoSubtitle,
                        selected = appearance == WidgetAppearance.SYSTEM,
                        onClick = { appearance = WidgetAppearance.SYSTEM }
                    )
                    HorizontalDivider(modifier = Modifier.padding(horizontal = 16.dp))
                    AppearanceRadioRow(
                        title = "Light",
                        subtitle = "Always use light appearance",
                        selected = appearance == WidgetAppearance.LIGHT,
                        onClick = { appearance = WidgetAppearance.LIGHT }
                    )
                    HorizontalDivider(modifier = Modifier.padding(horizontal = 16.dp))
                    AppearanceRadioRow(
                        title = "Dark",
                        subtitle = "Always use dark appearance",
                        selected = appearance == WidgetAppearance.DARK,
                        onClick = { appearance = WidgetAppearance.DARK }
                    )
                }
            }

            Spacer(modifier = Modifier.height(14.dp))

            Card(
                modifier = Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(16.dp),
                colors = CardDefaults.cardColors(
                    containerColor = MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.45f)
                )
            ) {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 16.dp, vertical = 14.dp)
                ) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        Text(
                            text = "Corner radius",
                            style = MaterialTheme.typography.labelLarge,
                            color = MaterialTheme.colorScheme.onSurfaceVariant
                        )
                        Text(
                            text = if (cornerRadiusDp == 0) "Square" else "${cornerRadiusDp} dp",
                            style = MaterialTheme.typography.labelLarge,
                            fontWeight = FontWeight.Medium,
                            color = MaterialTheme.colorScheme.onSurface
                        )
                    }
                    Spacer(modifier = Modifier.height(4.dp))
                    Slider(
                        value = cornerRadiusDp.toFloat(),
                        onValueChange = { raw ->
                            val snapped = ((raw / 2f).roundToInt()) * 2
                            cornerRadiusDp = WidgetThemeStore.clampCornerRadiusDp(snapped)
                        },
                        valueRange = WidgetThemeStore.MIN_CORNER_RADIUS_DP.toFloat()..WidgetThemeStore.MAX_CORNER_RADIUS_DP.toFloat(),
                        steps = ((WidgetThemeStore.MAX_CORNER_RADIUS_DP - WidgetThemeStore.MIN_CORNER_RADIUS_DP) / 2) - 1,
                        modifier = Modifier.fillMaxWidth()
                    )
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween
                    ) {
                        Text(
                            text = "Square",
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant
                        )
                        Text(
                            text = "Round",
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant
                        )
                    }
                }
            }

            Spacer(modifier = Modifier.height(24.dp))

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(12.dp)
            ) {
                OutlinedButton(
                    onClick = onCancel,
                    enabled = !saving,
                    modifier = Modifier.weight(1f)
                ) {
                    Text("Cancel")
                }
                Button(
                    onClick = {
                        if (saving) return@Button
                        saving = true
                        scope.launch {
                            onSave(currentConfig)
                        }
                    },
                    enabled = !saving,
                    modifier = Modifier.weight(1f)
                ) {
                    Text(if (saving) "Saving…" else "Save")
                }
            }
        }
    }
}

@Composable
private fun AppearanceRadioRow(
    title: String,
    subtitle: String,
    selected: Boolean,
    onClick: () -> Unit
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clickable(onClick = onClick)
            .padding(horizontal = 12.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically
    ) {
        RadioButton(
            selected = selected,
            onClick = onClick
        )
        Spacer(modifier = Modifier.width(8.dp))
        Column(modifier = Modifier.weight(1f)) {
            Text(
                text = title,
                style = MaterialTheme.typography.bodyLarge,
                fontWeight = FontWeight.Medium
            )
            Text(
                text = subtitle,
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant
            )
        }
    }
}

@Composable
private fun WidgetThemePreviewCard(
    resolved: ResolvedWidgetTheme,
    systemDark: Boolean,
    isPinnedPages: Boolean,
    cornerRadiusDp: Int
) {
    val surfaceColor = if (resolved.useMaterialSurface) {
        MaterialTheme.colorScheme.surface
    } else {
        resolved.surface.forDarkMode(systemDark)
    }
    val textColor = if (resolved.useMaterialSurface) {
        MaterialTheme.colorScheme.onSurface
    } else {
        resolved.text.forDarkMode(systemDark)
    }
    val mutedColor = if (resolved.useMaterialSurface) {
        MaterialTheme.colorScheme.onSurfaceVariant
    } else {
        resolved.muted.forDarkMode(systemDark)
    }
    val dividerColor = resolved.divider.forDarkMode(systemDark)
    val overdueBg = resolved.overdueRowBg.forDarkMode(systemDark)
    val overdueBadgeBg = resolved.overdueBadgeBg.forDarkMode(systemDark)
    val overdueFg = resolved.overdueFg.forDarkMode(systemDark)
    val upcomingBg = resolved.upcomingRowBg.forDarkMode(systemDark)
    val upcomingBadgeBg = resolved.upcomingBadgeBg.forDarkMode(systemDark)
    val upcomingFg = resolved.upcomingFg.forDarkMode(systemDark)
    val checkboxOutline = resolved.checkboxOutline.forDarkMode(systemDark)

    val previewShape = RoundedCornerShape(cornerRadiusDp.dp)

    if (isPinnedPages) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .clip(previewShape)
                .background(surfaceColor)
                .border(1.dp, dividerColor, previewShape)
                .padding(12.dp)
        ) {
            Text(
                text = "Pinned pages",
                color = textColor,
                fontSize = 15.sp,
                fontWeight = FontWeight.Bold
            )
            Spacer(modifier = Modifier.height(8.dp))
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(vertical = 5.dp),
                verticalAlignment = Alignment.CenterVertically
            ) {
                Text(text = "🗺️", fontSize = 14.sp)
                Spacer(modifier = Modifier.width(8.dp))
                Text(
                    text = "Roadmap",
                    color = textColor,
                    fontSize = 13.sp,
                    fontWeight = FontWeight.Medium,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis
                )
            }
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(vertical = 5.dp),
                verticalAlignment = Alignment.CenterVertically
            ) {
                Text(text = "📄", fontSize = 14.sp)
                Spacer(modifier = Modifier.width(8.dp))
                Text(
                    text = "Weekly notes",
                    color = textColor,
                    fontSize = 13.sp,
                    fontWeight = FontWeight.Medium,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis
                )
            }
        }
        return
    }

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(previewShape)
            .background(surfaceColor)
            .border(1.dp, dividerColor, previewShape)
            .padding(top = 10.dp)
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 12.dp, vertical = 2.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            Text(
                text = "Tasks",
                color = textColor,
                fontSize = 15.sp,
                fontWeight = FontWeight.Bold
            )
        }
        Spacer(modifier = Modifier.height(6.dp))
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .height(1.dp)
                .background(dividerColor)
        )
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .background(overdueBg)
                .padding(start = 12.dp, end = 12.dp, top = 8.dp, bottom = 8.dp),
            verticalAlignment = Alignment.Top
        ) {
            Box(
                modifier = Modifier
                    .padding(top = 2.dp)
                    .size(18.dp)
                    .border(1.8.dp, overdueFg, RoundedCornerShape(4.dp))
            )
            Spacer(modifier = Modifier.width(10.dp))
            Column(modifier = Modifier.weight(1f)) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    Text(
                        text = "Cleaning",
                        color = textColor,
                        fontSize = 13.sp,
                        fontWeight = FontWeight.Bold,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f)
                    )
                    Spacer(modifier = Modifier.width(6.dp))
                    Box(
                        modifier = Modifier
                            .clip(RoundedCornerShape(6.dp))
                            .background(overdueBadgeBg)
                            .padding(horizontal = 6.dp, vertical = 2.dp)
                    ) {
                        Text(
                            text = "Overdue",
                            color = overdueFg,
                            fontSize = 10.sp,
                            fontWeight = FontWeight.Bold
                        )
                    }
                }
                Text(
                    text = "5m ago · Today, 19:35 · Every day",
                    color = overdueFg,
                    fontSize = 11.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis
                )
                Text(
                    text = "Next: bob · Pool: alice, bob · Home",
                    color = mutedColor,
                    fontSize = 10.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis
                )
            }
        }
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .height(1.dp)
                .background(dividerColor)
        )
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .background(upcomingBg)
                .padding(start = 12.dp, end = 12.dp, top = 8.dp, bottom = 8.dp),
            verticalAlignment = Alignment.Top
        ) {
            Box(
                modifier = Modifier
                    .padding(top = 2.dp)
                    .size(18.dp)
                    .border(1.8.dp, checkboxOutline, RoundedCornerShape(4.dp))
            )
            Spacer(modifier = Modifier.width(10.dp))
            Column(modifier = Modifier.weight(1f)) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    Text(
                        text = "Water plants",
                        color = textColor,
                        fontSize = 13.sp,
                        fontWeight = FontWeight.Bold,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f)
                    )
                    Spacer(modifier = Modifier.width(6.dp))
                    Box(
                        modifier = Modifier
                            .clip(RoundedCornerShape(6.dp))
                            .background(upcomingBadgeBg)
                            .padding(horizontal = 6.dp, vertical = 2.dp)
                    ) {
                        Text(
                            text = "In 2h",
                            color = upcomingFg,
                            fontSize = 10.sp,
                            fontWeight = FontWeight.Bold
                        )
                    }
                }
                Text(
                    text = "Tomorrow, 09:00 · Daily · 09:00",
                    color = mutedColor,
                    fontSize = 11.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis
                )
                Text(
                    text = "Anyone · Home",
                    color = mutedColor,
                    fontSize = 10.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis
                )
            }
        }
    }
}
