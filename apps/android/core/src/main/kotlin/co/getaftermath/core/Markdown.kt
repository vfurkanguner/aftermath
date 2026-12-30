package co.getaftermath.core

// The Markdown an agent's answer uses: headings, lists, code, quotes, tables as they are, and emphasis in a line.

sealed interface Md {
    data class Heading(val level: Int, val text: List<Span>) : Md
    data class Paragraph(val text: List<Span>) : Md
    /** `mark`: "•", or the number of an ordered list. */
    data class Item(val depth: Int, val mark: String, val text: List<Span>) : Md
    data class Code(val language: String, val text: String) : Md
    data class Quote(val text: List<Span>) : Md
    data object Rule : Md
}

data class Span(val text: String, val bold: Boolean = false, val italic: Boolean = false, val code: Boolean = false, val strike: Boolean = false, val link: String? = null)

fun markdown(source: String): List<Md> {
    val out = ArrayList<Md>()
    val paragraph = ArrayList<String>()
    fun flush() {
        if (paragraph.isNotEmpty()) out += Md.Paragraph(spans(paragraph.joinToString("\n")))
        paragraph.clear()
    }
    val lines = source.lines()
    var i = 0
    while (i < lines.size) {
        val line = lines[i++]
        val t = line.trim()
        val fence = Regex("^(`{3,}|~{3,})(.*)$").find(t)
        if (fence != null) {
            flush()
            val mark = fence.groupValues[1]
            val code = ArrayList<String>()
            // An open fence runs to the end: the answer is still being written.
            while (i < lines.size && !(lines[i].trim().startsWith(mark) && lines[i].trim().trim(mark[0]).isEmpty())) code += lines[i++]
            i++
            out += Md.Code(fence.groupValues[2].trim(), code.joinToString("\n"))
            continue
        }
        val heading = Regex("^(#{1,6})\\s+(.*?)\\s*#*$").find(t)
        val item = Regex("^(\\s*)([-*+]|\\d{1,9}[.)])\\s+(.*)$").find(line)
        when {
            t.isEmpty() -> flush()
            Regex("^([-*_])(\\s*\\1){2,}$").matches(t) -> {
                flush()
                out += Md.Rule
            }
            heading != null -> {
                flush()
                out += Md.Heading(heading.groupValues[1].length, spans(heading.groupValues[2]))
            }
            item != null -> {
                flush()
                val mark = item.groupValues[2]
                val body = item.groupValues[3].replace(Regex("^\\[ ]\\s+"), "☐ ").replace(Regex("^\\[[xX]]\\s+"), "☑ ")
                out += Md.Item(item.groupValues[1].replace("\t", "    ").length / 2, if (mark[0].isDigit()) mark.dropLast(1) + "." else "•", spans(body))
            }
            t.startsWith(">") -> {
                flush()
                out += Md.Quote(spans(t.drop(1).trim()))
            }
            else -> paragraph += t
        }
    }
    flush()
    return out
}

private val INLINE = Regex("(`+)(.+?)\\1|\\*\\*(.+?)\\*\\*|__(.+?)__|~~(.+?)~~|\\*(?![\\s*])(.+?)\\*|(?<![A-Za-z0-9])_(?!\\s)(.+?)_(?![A-Za-z0-9])|\\[([^]]+)]\\(([^)\\s]+)[^)]*\\)|(https?://[^\\s<>)]+[^\\s<>).,;:!?])", RegexOption.DOT_MATCHES_ALL)

fun spans(text: String, base: Span = Span("")): List<Span> {
    val out = ArrayList<Span>()
    var at = 0
    for (m in INLINE.findAll(text)) {
        if (m.range.first > at) out += base.copy(text = text.substring(at, m.range.first))
        val g = m.groupValues
        out += when {
            g[2].isNotEmpty() -> listOf(base.copy(text = g[2].trim().ifEmpty { g[2] }, code = true))
            g[3].isNotEmpty() -> spans(g[3], base.copy(bold = true))
            g[4].isNotEmpty() -> spans(g[4], base.copy(bold = true))
            g[5].isNotEmpty() -> spans(g[5], base.copy(strike = true))
            g[6].isNotEmpty() -> spans(g[6], base.copy(italic = true))
            g[7].isNotEmpty() -> spans(g[7], base.copy(italic = true))
            // Web pages only: an agent's words do not open other apps.
            g[8].isNotEmpty() -> spans(g[8], base.copy(link = g[9].takeIf { it.startsWith("https://") || it.startsWith("http://") }))
            else -> listOf(base.copy(text = g[10], link = base.link ?: g[10]))
        }
        at = m.range.last + 1
    }
    if (at < text.length) out += base.copy(text = text.substring(at))
    return out
}
