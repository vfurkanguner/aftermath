package co.getaftermath.app

import androidx.compose.animation.core.CubicBezierEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.LocalTextSelectionColors
import androidx.compose.foundation.text.selection.TextSelectionColors
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.scale
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

/** The iPhone's palette (`AftermathDesign/Palette.swift`): greys, and colour only where work has a state. */
class Palette(
    val bg: Color, val card: Color, val fill: Color, val active: Color, val line: Color,
    val text: Color, val text2: Color, val text3: Color, val muted: Color,
    val link: Color, val action: Color, val tint: Color, val onTint: Color, val danger: Color, val on: Color,
    val working: Color, val needsYou: Color, val done: Color, val queued: Color, val failed: Color,
)

private val Graphite = Palette(
    bg = Color(0xFF222222), card = Color(0xFF2E2E2E), fill = Color(0xFF383838), active = Color(0xFF484848), line = Color(0xFF3D3D3D),
    text = Color(0xFFF6F4EF), text2 = Color(0xFFC9C7C2), text3 = Color(0xFFA6A4A0), muted = Color(0xFF8A8884),
    link = Color(0xFF8FBCF7), action = Color(0xFF0A84FF), tint = Color(0xFFF6F4EF), onTint = Color(0xFF191919), danger = Color(0xFFFF8F73), on = Color(0xFF86D9A5),
    working = Color(0xFF8FBCF7), needsYou = Color(0xFFFFCB3D), done = Color(0xFF86D9A5), queued = Color(0xFF7B7976), failed = Color(0xFFFF8F73),
)
private val Daylight = Palette(
    bg = Color(0xFFFFFFFF), card = Color(0xFFF4F4F5), fill = Color(0xFFEAEAEC), active = Color(0xFFD6D6DA), line = Color(0x14000000),
    text = Color(0xFF0A0A0A), text2 = Color(0xFF55555A), text3 = Color(0xFF636368), muted = Color(0xFF86868B),
    link = Color(0xFF0066CC), action = Color(0xFF007AFF), tint = Color(0xFF0A0A0A), onTint = Color(0xFFFFFFFF), danger = Color(0xFFC81E1E), on = Color(0xFF34A864),
    working = Color(0xFF3B7DD8), needsYou = Color(0xFFB98500), done = Color(0xFF2F9E5B), queued = Color(0xFF86868B), failed = Color(0xFFE0563A),
)

private val LocalPalette = staticCompositionLocalOf { Graphite }
val colors: Palette @Composable get() = LocalPalette.current

object Type {
    val title = TextStyle(fontSize = 36.sp, lineHeight = 42.sp, fontWeight = FontWeight.Bold)
    val head = TextStyle(fontSize = 20.sp, lineHeight = 26.sp, fontWeight = FontWeight.SemiBold)
    val body = TextStyle(fontSize = 18.sp, lineHeight = 27.sp)
    val row = TextStyle(fontSize = 17.sp, lineHeight = 23.sp, fontWeight = FontWeight.Medium)
    val label = TextStyle(fontSize = 16.sp, lineHeight = 22.sp)
    val small = TextStyle(fontSize = 14.sp, lineHeight = 19.sp)
}

@Composable
fun AftermathTheme(dark: Boolean = isSystemInDarkTheme(), content: @Composable () -> Unit) {
    val p = if (dark) Graphite else Daylight
    val scheme = (if (dark) darkColorScheme() else lightColorScheme()).copy(
        primary = p.action, onPrimary = Color.White, background = p.bg, onBackground = p.text, surface = p.bg, onSurface = p.text, onSurfaceVariant = p.text3,
        surfaceContainer = p.card, surfaceContainerLow = p.card, surfaceContainerHigh = p.card, error = p.danger,
    )
    MaterialTheme(colorScheme = scheme) {
        CompositionLocalProvider(LocalPalette provides p, LocalTextSelectionColors provides TextSelectionColors(p.action, p.action.copy(alpha = 0.4f)), content = content)
    }
}

/** The five shapes work has, on the design's 40 × 40 grid; `words` is what a screen reader says. */
enum class Shape(val words: String) { WORKING("Working"), NEEDS_YOU("Needs you"), DONE("Done"), QUEUED("Queued"), FAILED("Failed") }

private val STAR = floatArrayOf(20f, 3f, 24.6f, 9.2f, 32f, 8f, 30.8f, 15.4f, 37f, 20f, 30.8f, 24.6f, 32f, 32f, 24.6f, 30.8f, 20f, 37f, 15.4f, 30.8f, 8f, 32f, 9.2f, 24.6f, 3f, 20f, 9.2f, 15.4f, 8f, 8f, 15.4f, 9.2f)
private val TRIANGLE = floatArrayOf(20f, 6f, 35f, 33f, 5f, 33f)

private fun outline(points: FloatArray) = Path().apply {
    moveTo(points[0], points[1])
    for (i in 2 until points.size step 2) lineTo(points[i], points[i + 1])
    close()
}

@Composable
fun StateShape(shape: Shape, size: Dp = 20.dp, modifier: Modifier = Modifier) {
    val color = colors.run { when (shape) { Shape.WORKING -> working; Shape.NEEDS_YOU -> needsYou; Shape.DONE -> done; Shape.QUEUED -> queued; Shape.FAILED -> failed } }
    // Holds still when the person turned animations off: Compose follows the system's scale.
    val turn = if (shape != Shape.WORKING) 0f else {
        val t by rememberInfiniteTransition(label = "work").animateFloat(0f, 180f, infiniteRepeatable(tween(1_600, easing = CubicBezierEasing(0.6f, 0f, 0.3f, 1f)), RepeatMode.Restart), label = "turn")
        t
    }
    Canvas(modifier.size(size).rotate(turn).semantics { contentDescription = shape.words }) {
        scale(this.size.width / 40f, pivot = Offset.Zero) {
            when (shape) {
                Shape.WORKING -> for (from in listOf(-90f, 90f)) drawArc(color, from, 90f, useCenter = true, topLeft = Offset(4f, 4f), size = Size(32f, 32f))
                Shape.NEEDS_YOU -> drawPath(outline(STAR), color)
                Shape.DONE -> drawCircle(color, 16f, Offset(20f, 20f))
                Shape.QUEUED -> drawRoundRect(color, Offset(6f, 15f), Size(28f, 10f), CornerRadius(5f))
                Shape.FAILED -> outline(TRIANGLE).let {
                    drawPath(it, color)
                    drawPath(it, color, style = Stroke(3f, join = StrokeJoin.Round))
                }
            }
        }
    }
}

@Composable
fun Glyph(icon: ImageVector, size: Dp = 20.dp, color: Color = colors.text, words: String? = null, modifier: Modifier = Modifier) = Icon(icon, words, modifier.size(size), tint = color)

@Composable
fun RoundButton(icon: ImageVector, words: String, modifier: Modifier = Modifier, size: Dp = 44.dp, solid: Boolean = false, enabled: Boolean = true, onClick: () -> Unit) {
    val c = colors
    // Touched over 48 dp, whatever it is drawn at.
    Box(modifier.defaultMinSize(48.dp, 48.dp).clip(CircleShape).clickable(enabled = enabled, role = Role.Button, onClickLabel = words, onClick = onClick), Alignment.Center) {
        Box(Modifier.size(size).background(if (solid && enabled) c.tint else c.fill, CircleShape), Alignment.Center) { Glyph(icon, 20.dp, if (!enabled) c.muted else if (solid) c.onTint else c.text, words) }
    }
}

enum class Kind { ACTION, PLAIN, DANGER }

@Composable
fun BigButton(text: String, modifier: Modifier = Modifier, kind: Kind = Kind.ACTION, enabled: Boolean = true, icon: ImageVector? = null, onClick: () -> Unit) {
    val c = colors
    val back = if (kind == Kind.ACTION && enabled) c.action else c.fill
    Row(modifier.clip(CircleShape).background(back).clickable(enabled = enabled, role = Role.Button, onClick = onClick).defaultMinSize(minHeight = 54.dp).padding(horizontal = 24.dp, vertical = 12.dp), Arrangement.spacedBy(8.dp, Alignment.CenterHorizontally), Alignment.CenterVertically) {
        val ink = if (!enabled) c.muted else when (kind) { Kind.ACTION -> Color.White; Kind.PLAIN -> c.text; Kind.DANGER -> c.danger }
        if (icon != null) Glyph(icon, 18.dp, ink)
        Text(text, style = Type.row.copy(fontWeight = FontWeight.SemiBold), color = ink)
    }
}

/** A row of a card or a sheet. */
@Composable
fun CardRow(title: String, detail: String? = null, icon: ImageVector? = null, danger: Boolean = false, onClick: (() -> Unit)? = null, trailing: @Composable RowScope.() -> Unit = {}) {
    val c = colors
    Row(Modifier.clip(RoundedCornerShape(22.dp)).then(if (onClick != null) Modifier.clickable(role = Role.Button, onClick = onClick) else Modifier).defaultMinSize(minHeight = 56.dp).padding(horizontal = 16.dp, vertical = 10.dp), Arrangement.spacedBy(12.dp), Alignment.CenterVertically) {
        if (icon != null) Glyph(icon, 22.dp, if (danger) c.danger else c.text2)
        androidx.compose.foundation.layout.Column(Modifier.weight(1f)) {
            Text(title, style = Type.row, color = if (danger) c.danger else c.text)
            if (detail != null) Text(detail, style = Type.small, color = c.text3)
        }
        trailing()
    }
}
