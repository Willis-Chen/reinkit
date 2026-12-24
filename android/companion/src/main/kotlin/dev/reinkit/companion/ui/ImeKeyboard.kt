package dev.reinkit.companion.ui

import android.content.res.ColorStateList
import android.content.res.Configuration
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.InsetDrawable
import android.graphics.drawable.RippleDrawable
import android.text.InputType
import android.text.TextUtils
import android.view.Gravity
import android.view.KeyEvent
import android.view.View
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputConnection
import android.view.inputmethod.InputMethodManager
import android.widget.Button
import android.widget.LinearLayout
import android.widget.LinearLayout.LayoutParams
import android.widget.TextView
import dev.reinkit.companion.R
import kotlin.math.roundToInt

/** The on-device accessory never requests a window or captures hardware key events. */
internal class ImeKeyboard(
    private val ime: ReinKitIme,
) {
    private val resources = ime.resources

    private enum class Page { LETTERS, NUMBERS, SYMBOLS, EMOJI }

    private enum class Tone { TOOL, KEY, SPECIAL, ACCENT }

    private val dark = resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK == Configuration.UI_MODE_NIGHT_YES
    private val ink = color("#1B1C2A", "#F2F1F9")
    private val accent = color("#6048D9", "#AE9AFF")
    private val compact = resources.configuration.screenHeightDp < 480
    private val rowHeight = dp(if (compact) 37 else 52)
    private val recent = mutableListOf<String>()
    private var owner: String? = null
    private var remember = false
    private var page = Page.LETTERS
    private var category = 1
    private var shift = false
    private var textField = false
    private var chinese = false
    private var chineseFull = true
    private var englishFull = false
    private val pinyin get() = chinese && textField
    private val wide get() = textField && (if (pinyin) chineseFull else englishFull)
    private var spelling = ""
    private var choices = emptyList<PinyinLexicon.Candidate>()
    private var offset = 0
    private val header = LinearLayout(ime).apply { orientation = LinearLayout.VERTICAL }
    private var enter: Button? = null
    private var enterLabel = ""
    private var epoch = -1L
    private var multiline = false
    private var actionId: Int? = null
    private var actionLabel = ""
    private var separateAction = false
    private var repeatKey: Button? = null
    private val repeatDelete =
        object : Runnable {
            override fun run() {
                val key = repeatKey ?: return
                if (key.isPressed && key.isShown && connection() != null) {
                    erase()
                    view.postDelayed(this, 75)
                } else {
                    repeatKey = null
                }
            }
        }

    val view =
        LinearLayout(ime).apply {
            orientation = LinearLayout.VERTICAL
            layoutDirection = View.LAYOUT_DIRECTION_LTR
            setPadding(dp(4), 0, dp(4), dp(4))
            setBackgroundColor(color("#EAEBF2", "#20212B"))
        }

    fun bind(
        info: EditorInfo,
        generation: Long,
        writable: Boolean,
        sensitive: Boolean,
    ) {
        unbind()
        remember = writable && !sensitive && info.imeOptions and EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING == 0
        if (!remember || owner != info.packageName) recent.clear()
        owner = info.packageName
        if (!writable) {
            row(toolbar = true) {
                key("切换输入法", tone = Tone.TOOL) { picker() }
                hideKey()
            }
            return
        }
        epoch = generation
        val kind = info.inputType and InputType.TYPE_MASK_CLASS
        textField = kind == InputType.TYPE_CLASS_TEXT
        multiline = textField && info.inputType and InputType.TYPE_TEXT_FLAG_MULTI_LINE != 0
        page =
            when (kind) {
                InputType.TYPE_CLASS_NUMBER, InputType.TYPE_CLASS_PHONE, InputType.TYPE_CLASS_DATETIME -> Page.NUMBERS
                else -> Page.LETTERS
            }
        shift = false
        // Some apps expose a submit action but reserve the Enter key for line breaks.
        separateAction = info.imeOptions and EditorInfo.IME_FLAG_NO_ENTER_ACTION != 0
        val custom = !info.actionLabel.isNullOrBlank()
        val action = info.imeOptions and EditorInfo.IME_MASK_ACTION
        actionLabel =
            when {
                custom -> info.actionLabel.toString().take(12)
                action == EditorInfo.IME_ACTION_SEARCH -> "搜索"
                action == EditorInfo.IME_ACTION_SEND -> "发送"
                action == EditorInfo.IME_ACTION_NEXT -> "下一项"
                action == EditorInfo.IME_ACTION_PREVIOUS -> "上一项"
                action == EditorInfo.IME_ACTION_GO -> "前往"
                action == EditorInfo.IME_ACTION_DONE -> "完成"
                else -> ""
            }
        actionId =
            when {
                custom -> info.actionId
                actionLabel.isEmpty() -> null
                else -> action
            }
        render()
    }

    fun unbind() {
        epoch = -1
        enter = null
        spelling = ""
        choices = emptyList()
        header.removeAllViews()
        repeatKey = null
        view.removeCallbacks(repeatDelete)
        view.removeAllViews()
    }

    private fun connection(): InputConnection? = ime.keyboardConnection(epoch)

    private fun picker() {
        ime.getSystemService(InputMethodManager::class.java).showInputMethodPicker()
    }

    private fun render() {
        repeatKey = null
        view.removeCallbacks(repeatDelete)
        view.removeAllViews()
        enter = null
        if (page == Page.EMOJI) {
            emoji()
        } else {
            view.addView(header, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT))
            renderHeader()
            if (page == Page.LETTERS) {
                row { characters("qwertyuiop") }
                row {
                    space(0.5f)
                    characters("asdfghjkl")
                    space(0.5f)
                }
                row {
                    key("⇧", 1.5f, if (shift) Tone.ACCENT else Tone.SPECIAL, "大写", 23) {
                        if (spelling.isNotEmpty()) return@key
                        shift = !shift
                        render()
                    }
                    characters("zxcvbnm")
                    deleteKey()
                }
            } else {
                val symbols = page == Page.SYMBOLS
                row { characters(if (symbols) "~`|•√π÷×±=" else "1234567890") }
                row { characters(if (symbols) "£€¥¢^°{}[]" else "@#$%&-+()/") }
                row {
                    key(if (symbols) "123" else "=\\<", 1.5f, Tone.SPECIAL, if (symbols) "数字" else "更多符号") {
                        show(if (symbols) Page.NUMBERS else Page.SYMBOLS)
                    }
                    characters(
                        when {
                            symbols && wide -> "_\\<>‘’…"
                            symbols -> "_\\<>«»…"
                            wide -> "*“”:;!?"
                            else -> "*\"':;!?"
                        },
                    )
                    deleteKey()
                }
            }
        }
        row {
            val abc = page != Page.LETTERS
            key(if (abc) "ABC" else "?123", 1.6f, Tone.SPECIAL, if (abc) "字母" else "数字和符号") {
                show(if (abc) Page.LETTERS else Page.NUMBERS)
            }
            if (page == Page.EMOJI) {
                deleteKey()
            } else {
                key("☺︎", 1.2f, Tone.SPECIAL, "Emoji", 23) { show(Page.EMOJI) }
            }
            symbol(',')
            key("空格", if (textField) 2.5f else 3.5f) {
                if (spelling.isEmpty()) commit(" ") else selectFirst()
            }
            symbol('.')
            if (textField) {
                key(
                    if (pinyin) "中/英" else "英/中",
                    1.4f,
                    if (pinyin) Tone.ACCENT else Tone.SPECIAL,
                    if (pinyin) "切换到英文" else "切换到中文拼音",
                    13,
                ) {
                    clearSpelling()
                    chinese = !chinese
                    show(Page.LETTERS)
                }
            }
            val id = actionId.takeUnless { separateAction }
            enterLabel =
                if (id != null) {
                    actionLabel
                } else if (multiline) {
                    "换行"
                } else {
                    "回车"
                }
            enter =
                key(if (spelling.isNotEmpty()) "原文" else enterLabel, 2f, Tone.ACCENT) {
                    when {
                        spelling.isNotEmpty() -> if (commit(spelling)) clearSpelling()
                        id != null -> connection()?.performEditorAction(id)
                        multiline -> commit("\n")
                        else -> press(KeyEvent.KEYCODE_ENTER)
                    }
                }
        }
    }

    private fun renderHeader() {
        header.removeAllViews()
        val composing = spelling.isNotEmpty()
        enter?.text = if (composing) "原文" else enterLabel
        if (composing) {
            renderCandidates()
            return
        }
        row(toolbar = true, parent = header) {
            key("全选", tone = Tone.TOOL) { connection()?.performContextMenuAction(android.R.id.selectAll) }
            key("←", name = "光标左移", size = 22, tone = Tone.TOOL) { press(KeyEvent.KEYCODE_DPAD_LEFT) }
            key("→", name = "光标右移", size = 22, tone = Tone.TOOL) { press(KeyEvent.KEYCODE_DPAD_RIGHT) }
            val action = actionId
            if (action != null && separateAction) {
                key(actionLabel, tone = Tone.ACCENT) { connection()?.performEditorAction(action) }
            } else if (multiline && action != null) {
                key("换行", tone = Tone.TOOL) { commit("\n") }
            }
            if (textField) widthKey()
            key("切换", name = "切换输入法", tone = Tone.TOOL) { picker() }
            hideKey()
        }
        if (pinyin) shortcuts(header)
    }

    private fun LinearLayout.widthKey() {
        key(if (wide) "全角" else "半角", tone = Tone.SPECIAL) {
            if (pinyin) chineseFull = !chineseFull else englishFull = !englishFull
            render()
        }
    }

    // Reserve the candidate row on every Chinese page so the keys stay anchored.
    private fun shortcuts(parent: LinearLayout) {
        row(toolbar = true, parent = parent) {
            val keys =
                when (page) {
                    Page.NUMBERS -> if (wide) "[]<>\\‘’^_" else "[]<>\\~|^_"
                    Page.SYMBOLS -> if (wide) "?!@:;“”()" else "?!@:;\"'()"
                    else -> if (wide) "?!\\:;“”()" else "?!\\:;\"'()"
                }
            for (char in keys) symbol(char)
        }
    }

    private fun renderCandidates() {
        row(toolbar = true, parent = header) {
            addView(
                TextView(ime).apply {
                    setPadding(dp(10), 0, dp(4), 0)
                    gravity = Gravity.CENTER_VERTICAL
                    setTextColor(accent)
                    setSingleLine(true)
                    ellipsize = TextUtils.TruncateAt.START
                    text = spelling
                },
                LayoutParams(0, LayoutParams.MATCH_PARENT, 3.5f),
            )
            key("分词", tone = Tone.TOOL) { if (!spelling.endsWith("'")) append("'") }
            key("清空", tone = Tone.TOOL) { clearSpelling() }
            widthKey()
            hideKey()
        }
        row(toolbar = true, parent = header) {
            if (choices.isEmpty()) {
                addView(
                    TextView(ime).apply {
                        gravity = Gravity.CENTER
                        setTextColor(ink)
                        setText(if (ime.lexicon == null) R.string.ime_loading else R.string.ime_no_match)
                    },
                    LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT),
                )
                return@row
            }
            pageKey(-1)
            for (index in offset until offset + PAGE_SIZE) {
                val candidate = choices.getOrNull(index)
                if (candidate == null) {
                    space(1f)
                } else {
                    val length = candidate.word.length
                    key(
                        candidate.word,
                        weight = length.coerceIn(2, 6) * 0.55f,
                        tone = if (index == 0) Tone.ACCENT else Tone.TOOL,
                        size = if (length <= 3) 19 else 16,
                    ) { select(candidate) }
                }
            }
            pageKey(1)
        }
    }

    private fun LinearLayout.pageKey(direction: Int) {
        val next = offset + direction * PAGE_SIZE
        val button =
            key(
                if (direction < 0) "‹" else "›",
                0.7f,
                Tone.TOOL,
                if (direction < 0) "上一页" else "下一页",
                24,
            ) {
                offset = next
                renderHeader()
            }
        if (next !in choices.indices) {
            button.isEnabled = false
            button.alpha = 0.3f
        }
    }

    fun clearSpelling() {
        if (spelling.isEmpty()) return
        spelling = ""
        refreshCandidates()
    }

    fun refreshCandidates() {
        if (epoch < 0 || !pinyin || page != Page.LETTERS) return
        offset = 0
        choices = ime.lexicon?.candidates(spelling).orEmpty()
        renderHeader()
    }

    private fun append(letter: String) {
        if (spelling.length >= 48 || connection() == null) return
        spelling += letter
        refreshCandidates()
    }

    private fun select(candidate: PinyinLexicon.Candidate) {
        if (!commit(candidate.word)) return
        spelling = candidate.remaining
        refreshCandidates()
    }

    private fun selectFirst() {
        choices.firstOrNull()?.let(::select)
    }

    private fun LinearLayout.symbol(char: Char) {
        val value = punctuation(char, wide)
        key(value, size = 20) {
            val first = choices.firstOrNull()
            if (spelling.isEmpty()) {
                commit(value)
            } else if (first != null && first.remaining.isEmpty() && commit(first.word + value)) {
                clearSpelling()
            }
        }
    }

    private fun show(next: Page) {
        if (spelling.isNotEmpty()) {
            selectFirst()
            if (spelling.isNotEmpty()) return
        }
        page = next
        shift = false
        if (page == Page.EMOJI) category = 1
        render()
    }

    private fun LinearLayout.hideKey() {
        key("收起", tone = Tone.TOOL, name = "收起键盘") { ime.requestHideSelf(0) }
    }

    private fun erase() {
        if (spelling.isEmpty()) {
            press(KeyEvent.KEYCODE_DEL)
        } else {
            spelling = spelling.dropLast(1)
            refreshCandidates()
        }
    }

    private fun LinearLayout.deleteKey() {
        val delete = key("⌫", 1.5f, Tone.SPECIAL, "退格", 22) { erase() }
        delete.setOnLongClickListener {
            repeatKey = delete
            repeatDelete.run()
            true
        }
    }

    private fun press(code: Int) {
        if (connection() != null) ime.sendDownUpKeyEvents(code)
    }

    private fun commit(text: String): Boolean = connection()?.commitText(text, 1) == true

    private fun LinearLayout.characters(keys: String) {
        for (char in keys) {
            if (page != Page.LETTERS) {
                symbol(char)
                continue
            }
            val value = if (shift) char.uppercase() else char.toString()
            key(value, size = 20) {
                if (pinyin && !shift) {
                    append(value)
                } else if (commit(value) && shift) {
                    shift = false
                    render()
                }
            }
        }
    }

    private fun emoji() {
        row(toolbar = true) {
            for ((index, tab) in categories.withIndex()) {
                key(tab.first, tone = if (index == category) Tone.ACCENT else Tone.TOOL) {
                    category = index
                    render()
                }
            }
            if (textField) widthKey()
            hideKey()
        }
        if (pinyin) shortcuts(view)
        val items = if (category == 0) recent.toList() else categories[category].second
        if (items.isEmpty()) {
            view.addView(
                TextView(ime).apply {
                    gravity = Gravity.CENTER
                    setTextColor(ink)
                    setText(R.string.ime_empty)
                },
                LayoutParams(LayoutParams.MATCH_PARENT, rowHeight * 3),
            )
            return
        }
        repeat(3) { y ->
            row {
                repeat(8) { x ->
                    val value = items.getOrNull(y * 8 + x)
                    if (value == null) {
                        space(1f)
                    } else {
                        key(value, size = 24, tone = Tone.TOOL) {
                            if (commit(value) && remember) {
                                recent.remove(value)
                                recent.add(0, value)
                                if (recent.size > 24) recent.removeAt(24)
                            }
                        }
                    }
                }
            }
        }
    }

    private fun row(
        toolbar: Boolean = false,
        parent: LinearLayout = view,
        build: LinearLayout.() -> Unit,
    ) {
        val line = LinearLayout(ime)
        line.gravity = Gravity.CENTER
        line.build()
        parent.addView(line, LayoutParams(LayoutParams.MATCH_PARENT, if (toolbar) dp(if (compact) 32 else 42) else rowHeight))
    }

    private fun LinearLayout.space(weight: Float) {
        addView(View(context), LayoutParams(0, LayoutParams.MATCH_PARENT, weight))
    }

    private fun LinearLayout.key(
        label: String,
        weight: Float = 1f,
        tone: Tone = Tone.KEY,
        name: String = label,
        size: Int = 14,
        click: () -> Unit,
    ): Button {
        val fill =
            when (tone) {
                Tone.TOOL -> Color.TRANSPARENT
                Tone.KEY -> color("#FFFFFF", "#393B49")
                Tone.SPECIAL -> color("#D5D8E6", "#4A4C60")
                Tone.ACCENT -> accent
            }
        val shape =
            GradientDrawable().apply {
                cornerRadius = dp(9).toFloat()
                setColor(fill)
            }
        val ripple =
            RippleDrawable(
                ColorStateList.valueOf(color("#426048D9", "#55D1CAFF")),
                shape,
                GradientDrawable().apply {
                    cornerRadius = dp(9).toFloat()
                    setColor(Color.WHITE)
                },
            )
        val key =
            Button(context).apply {
                stateListAnimator = null
                background = InsetDrawable(ripple, dp(2), dp(3), dp(2), dp(3))
                val arrow = label == "←" || label == "→"
                setPadding(0, 0, 0, if (arrow) dp(5) else 0)
                gravity = Gravity.CENTER
                setAllCaps(false)
                setSingleLine(true)
                includeFontPadding = false
                ellipsize = TextUtils.TruncateAt.END
                setTextColor(if (tone == Tone.ACCENT) color("#FFFFFF", "#231C42") else ink)
                setTextSize(android.util.TypedValue.COMPLEX_UNIT_DIP, size.toFloat())
                typeface = Typeface.create(if (size <= 14) "sans-serif-medium" else "sans-serif", Typeface.NORMAL)
                text = label
                if (name != label) contentDescription = name
                setOnClickListener { if (isShown) click() }
            }
        addView(key, LayoutParams(0, LayoutParams.MATCH_PARENT, weight))
        return key
    }

    private fun color(
        light: String,
        night: String,
    ) = Color.parseColor(if (dark) night else light)

    private fun dp(value: Int) = (value * resources.displayMetrics.density).roundToInt()

    private companion object {
        const val PAGE_SIZE = 4
        val categories =
            listOf(
                "最近" to emptyList(),
                "表情" to "😀 😃 😄 😁 😆 😅 😂 🤣 😊 😇 🙂 🙃 😉 😍 😘 😋 😎 🤔 😴 😭 😡 😱 😷 🤗".split(" "),
                "手势" to "👍 👎 👌 ✌️ 👏 🙌 🙏 👋 🤝 💪 🤞 👊 ☝️ 👇 👈 👉 👍🏻 👍🏽 👍🏿 👋🏽 👩‍💻 👨‍💻 👨‍👩‍👧‍👦 👀".split(" "),
                "生活" to "🐱 🐶 🐼 🐰 🦊 🐣 🐳 🦋 🌸 🌹 🍀 🌈 ☀️ 🌙 ⭐ ❄️ 🍎 🍉 🍕 🍔 🍰 ☕ 🍺 🎂".split(" "),
                "符号" to "❤️ 💛 💚 💙 💜 💔 💕 💯 ✅ ❌ ⚠️ ❓ ❗ 💡 🔥 ✨ 🎉 🎁 🎈 🎵 🚀 🏆 🔔 🕐".split(" "),
            )
    }
}
