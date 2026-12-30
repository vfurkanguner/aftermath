package co.getaftermath.core

// The bots' figures and colours, worked out from the desktop's (`apps/web/src/bots/bot-figures.ts`): change them there.

/** How a bot looks: one of twelve figures, in one of eight colours. */
data class BotLook(val shape: String, val hue: Int)

/** A piece of a figure in a square of 100. `tone`: `l`ight, `m`iddle or `d`ark, the ground showing through. */
data class BotPiece(val tone: Char, val path: String)
data class BotHue(val hue: Int, val name: String, val dark: Long, val mid: Long, val light: Long, val dot: Long)

object BotFigures {
    const val CORNER = 23.6f
    val shapes: Map<String, List<BotPiece>> = linkedMapOf(
        "bowls" to pieces("lM14.59 14.59A35.41 35.41 0 0 0 85.41 14.59Z|mM28.12 50A21.88 21.88 0 0 0 71.88 50Z|lM36.47 71.88A13.53 13.53 0 0 0 63.53 71.88Z"),
        "arcs" to pieces("mM14.59 85.41H85.41A70.82 70.82 0 0 0 14.59 14.59Z|lM14.59 85.41H58.36A43.77 43.77 0 0 0 14.59 41.64Z|dM14.59 85.41H41.64A27.05 27.05 0 0 0 14.59 58.36Z"),
        "blades" to pieces("lM58.36 14.59L58.36 41.64L14.59 41.64A27.05 27.05 0 0 1 41.64 14.59Z|mM85.41 58.36L58.36 58.36L58.36 14.59A27.05 27.05 0 0 1 85.41 41.64Z|lM41.64 85.41L41.64 58.36L85.41 58.36A27.05 27.05 0 0 1 58.36 85.41Z|mM14.59 41.64L41.64 41.64L41.64 85.41A27.05 27.05 0 0 1 14.59 58.36Z"),
        "moon" to pieces("lM14.59 50a35.41 35.41 0 1 0 70.82 0a35.41 35.41 0 1 0 -70.82 0Z|dM37.68 40.44a21.88 21.88 0 1 0 43.77 0a21.88 21.88 0 1 0 -43.77 0Z|mM51.95 34.53a13.53 13.53 0 1 0 27.05 0a13.53 13.53 0 1 0 -27.05 0Z"),
        "bubble" to pieces("lM14.59 50a35.41 35.41 0 1 0 70.82 0a35.41 35.41 0 1 0 -70.82 0Z|lM14.59 50h35.41v35.41h-35.41Z|dM28.12 50a21.88 21.88 0 1 0 43.77 0a21.88 21.88 0 1 0 -43.77 0Z|mM36.47 50a13.53 13.53 0 1 0 27.05 0a13.53 13.53 0 1 0 -27.05 0Z"),
        "waves" to pieces("lM14.59 50A21.88 21.88 0 0 1 58.36 50Z|mM58.36 50A13.53 13.53 0 0 0 85.41 50Z"),
        "dots" to pieces("lM14.59 36.47a21.88 21.88 0 1 0 43.77 0a21.88 21.88 0 1 0 -43.77 0Z|mM58.36 71.88a13.53 13.53 0 1 0 27.05 0a13.53 13.53 0 1 0 -27.05 0Z|mM63.53 28.12a8.36 8.36 0 1 0 16.72 0a8.36 8.36 0 1 0 -16.72 0Z|mM14.59 77.05a8.36 8.36 0 1 0 16.72 0a8.36 8.36 0 1 0 -16.72 0Z"),
        "tiles" to pieces("lM14.59 14.59H58.36A43.77 43.77 0 0 1 14.59 58.36Z|mM58.36 14.59h27.05v43.77h-27.05Z|mM14.59 58.36h43.77v27.05h-43.77Z|lM58.36 71.88a13.53 13.53 0 1 0 27.05 0a13.53 13.53 0 1 0 -27.05 0Z"),
        "halves" to pieces("lM50 14.59A35.41 35.41 0 0 0 50 85.41Z|mM50 28.12A21.88 21.88 0 0 1 50 71.88Z|lM71.88 36.47A13.53 13.53 0 0 1 71.88 63.53Z"),
        "peak" to pieces("lM50 14.59L63.53 58.36H36.47Z|mM36.47 58.36H63.53L71.88 85.41H28.12Z"),
        "wheel" to pieces("lM58.36 58.36H14.59A43.77 43.77 0 0 1 58.36 14.59Z|lM58.36 58.36H85.41A27.05 27.05 0 0 1 58.36 85.41Z|mM58.36 58.36H85.41A27.05 27.05 0 0 0 58.36 31.31Z|mM58.36 58.36H31.31A27.05 27.05 0 0 0 58.36 85.41Z"),
        "bars" to pieces("lM28.12 14.59h43.77a13.53 13.53 0 0 1 0 27.05h-43.77a13.53 13.53 0 0 1 0 -27.05Z|mM28.12 58.36h16.72a13.53 13.53 0 0 1 0 27.05h-16.72a13.53 13.53 0 0 1 0 -27.05Z|lM63.53 71.88a8.36 8.36 0 1 0 16.72 0a8.36 8.36 0 1 0 -16.72 0Z"),
    )
    val hues = listOf(
        BotHue(162, "Green", 0xFF0E3625, 0xFF2C8E66, 0xFFAAE4C6, 0xFF63C095),
        BotHue(205, "Teal", 0xFF00353B, 0xFF008C99, 0xFF9BE3EB, 0xFF3FBFCC),
        BotHue(256, "Blue", 0xFF1A2E49, 0xFF4D7CBA, 0xFFB6D7FF, 0xFF7CADEF),
        BotHue(296, "Violet", 0xFF302846, 0xFF806CB4, 0xFFD8CBFF, 0xFFB19CE8),
        BotHue(340, "Pink", 0xFF402236, 0xFFA55F8F, 0xFFF6C2E3, 0xFFD98FC1),
        BotHue(4, "Rose", 0xFF44212B, 0xFFAF5C73, 0xFFFEC1CF, 0xFFE58DA3),
        BotHue(52, "Orange", 0xFF432512, 0xFFAD6638, 0xFFFBC8A9, 0xFFE29668),
        BotHue(85, "Gold", 0xFF3A2B07, 0xFF98741A, 0xFFEAD19E, 0xFFCBA553),
    )
    /** Off, or without a name yet. */
    val grey = BotHue(0, "Grey", 0xFF232325, 0xFF434347, 0xFF6C6C72, 0xFF6C6C72)

    fun hue(look: BotLook, grey: Boolean) = if (grey) this.grey else hues.firstOrNull { it.hue == look.hue } ?: hues.first()
    fun pieces(look: BotLook) = shapes[look.shape] ?: shapes.getValue("bowls")
    private fun pieces(all: String) = all.split('|').map { BotPiece(it[0], it.drop(1)) }
}
