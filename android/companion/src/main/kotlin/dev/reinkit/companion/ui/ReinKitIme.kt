package dev.reinkit.companion.ui

import android.inputmethodservice.InputMethodService
import android.os.Handler
import android.os.Looper
import android.text.InputType
import android.view.KeyEvent
import android.view.View
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.ExtractedTextRequest
import android.view.inputmethod.InputConnection
import com.google.gson.JsonObject
import dev.reinkit.companion.BootstrapProvider
import dev.reinkit.platform.ui.result
import java.util.UUID
import java.util.concurrent.FutureTask
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException
import kotlin.concurrent.thread

class ReinKitIme : InputMethodService() {
    @Volatile internal var editing = false

    @Volatile private var epoch = 0L

    // Per start, including restarts. The epoch counter alone can repeat after service recreation.
    private var connectionId: String? = null
    private val main = Handler(Looper.getMainLooper())
    private var keyboard: ImeKeyboard? = null
    internal var lexicon: PinyinLexicon? = null
        private set

    // Keep the app visible in landscape, including on emulators with a hardware keyboard.
    override fun onEvaluateFullscreenMode() = false

    override fun onEvaluateInputViewShown() = super.onEvaluateInputViewShown() || editing

    override fun onCreateInputView(): View = ImeKeyboard(this).also { keyboard = it }.view

    override fun onStartInputView(
        info: EditorInfo,
        restarting: Boolean,
    ) {
        super.onStartInputView(info, restarting)
        keyboard?.bind(info, epoch, editing, sensitive(info))
    }

    override fun onFinishInputView(finishingInput: Boolean) {
        keyboard?.unbind()
        super.onFinishInputView(finishingInput)
    }

    internal fun keyboardConnection(expected: Long): InputConnection? =
        currentInputConnection?.takeIf {
            editing && epoch == expected && isInputViewShown
        }

    override fun onCreate() {
        super.onCreate()
        AppUi.ime = this
        // Decode the bundled dictionary off the input thread. No editor data
        // leaves the IME looper, even if the first tap precedes loading.
        thread(name = "ReinKit-Pinyin") {
            val dictionary = assets.open("pinyin.txt").use(::PinyinLexicon)
            main.post {
                lexicon = dictionary
                keyboard?.refreshCandidates()
            }
        }
    }

    override fun onKeyDown(
        keyCode: Int,
        event: KeyEvent,
    ): Boolean {
        if (!KeyEvent.isModifierKey(keyCode)) keyboard?.clearSpelling()
        return super.onKeyDown(keyCode, event)
    }

    override fun onStartInput(
        attribute: EditorInfo?,
        restarting: Boolean,
    ) {
        super.onStartInput(attribute, restarting)
        epoch++
        editing = attribute != null && attribute.inputType != InputType.TYPE_NULL
        connectionId = if (editing) UUID.randomUUID().toString() else null
        changed()
    }

    override fun onFinishInput() {
        editing = false
        connectionId = null
        epoch++
        changed()
        super.onFinishInput()
    }

    override fun onDestroy() {
        keyboard?.unbind()
        keyboard = null
        if (AppUi.ime === this) AppUi.ime = null
        super.onDestroy()
    }

    private fun changed() {
        BootstrapProvider.uiEvent(
            JsonObject()
                .apply {
                    addProperty("kind", "editor")
                    addProperty("backend", "ime")
                    addProperty("active", editing)
                    addProperty("editorEpoch", epoch)
                }.toString(),
        )
    }

    // Binder entry. Queue on the IME looper and reject if focus changes before dispatch.
    internal fun invoke(
        method: String,
        p: JsonObject,
    ): JsonObject {
        val expected = p["editorEpoch"]?.asLong ?: epoch
        val task =
            FutureTask {
                val connection = currentInputConnection
                val info = currentInputEditorInfo
                when {
                    AppUi.ime !== this || expected != epoch -> {
                        result(false, "STALE_EDITOR")
                    }

                    method == "ime.status" -> {
                        result(true).apply {
                            addProperty("editing", editing)
                            addProperty("editorEpoch", epoch)
                            addProperty("package", info?.packageName)
                            addProperty("action", info?.imeOptions?.and(EditorInfo.IME_MASK_ACTION))
                        }
                    }

                    !editing || connection == null || info == null -> {
                        result(false, "NO_EDITOR")
                    }

                    method == "ime.observe" || method == "ime.commitObserved" -> {
                        val id = connectionId
                        when {
                            id == null || info.packageName.isNullOrBlank() || sensitive(info) -> {
                                result(false, "NO_EDITOR")
                            }

                            method == "ime.observe" -> {
                                result(true).apply {
                                    addProperty("imeConnectionId", id)
                                    addProperty("package", info.packageName)
                                }
                            }

                            p.get("imeConnectionId")?.asString != id -> {
                                result(false, "STALE_EDITOR")
                            }

                            else -> {
                                dispatch("ime.commit", p, connection, info)
                            }
                        }
                    }

                    p.has("package") && p["package"].asString != info.packageName -> {
                        result(false, "STALE_EDITOR")
                    }

                    else -> {
                        dispatch(method, p, connection, info)
                    }
                }
            }
        main.post(task)
        return try {
            task.get(1600, TimeUnit.MILLISECONDS)
        } catch (_: TimeoutException) {
            main.removeCallbacks(task)
            throw IllegalStateException("EDITOR_TIMEOUT")
        }
    }

    private fun sensitive(info: EditorInfo): Boolean {
        val kind = info.inputType and InputType.TYPE_MASK_VARIATION
        val numeric = info.inputType and InputType.TYPE_MASK_CLASS == InputType.TYPE_CLASS_NUMBER
        return kind == InputType.TYPE_TEXT_VARIATION_PASSWORD ||
            kind == InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD ||
            kind == InputType.TYPE_TEXT_VARIATION_WEB_PASSWORD ||
            (numeric && kind == InputType.TYPE_NUMBER_VARIATION_PASSWORD)
    }

    private fun dispatch(
        method: String,
        p: JsonObject,
        c: InputConnection,
        info: EditorInfo,
    ): JsonObject {
        keyboard?.clearSpelling()
        val ok =
            when (method) {
                "ime.commit" -> {
                    c.commitText(text(p), 1)
                }

                "ime.edit" -> {
                    when (p["edit"].asString) {
                        "delete" -> {
                            c.deleteSurroundingTextInCodePoints((p["count"]?.asInt ?: 1).also { require(it in 1..32000) }, 0)
                        }

                        "selectAll" -> {
                            c.performContextMenuAction(android.R.id.selectAll)
                        }

                        "clear" -> {
                            c.performContextMenuAction(android.R.id.selectAll) && c.commitText("", 1)
                        }

                        "replace" -> {
                            c.commitText(text(p), 1)
                        }

                        "selection" -> {
                            c.setSelection(p["start"].asInt.also { require(it >= 0) }, p["end"].asInt.also { require(it >= 0) })
                        }

                        "move" -> {
                            val editor = c.getExtractedText(ExtractedTextRequest(), 0) ?: return result(false, "SELECTION_UNAVAILABLE")
                            val pos = (editor.selectionEnd + p["delta"].asInt.toLong()).coerceIn(0, editor.text.length.toLong()).toInt()
                            c.setSelection(pos + editor.startOffset, pos + editor.startOffset)
                        }

                        else -> {
                            return result(false, "UNSUPPORTED_ACTION")
                        }
                    }
                }

                "ime.action" -> {
                    when (p["action"].asString) {
                        "default" -> sendDefaultEditorAction(true)
                        "send" -> c.performEditorAction(EditorInfo.IME_ACTION_SEND)
                        "search" -> c.performEditorAction(EditorInfo.IME_ACTION_SEARCH)
                        "done" -> c.performEditorAction(EditorInfo.IME_ACTION_DONE)
                        "next" -> c.performEditorAction(EditorInfo.IME_ACTION_NEXT)
                        "go" -> c.performEditorAction(EditorInfo.IME_ACTION_GO)
                        "newline" -> c.commitText("\n", 1)
                        else -> return result(false, "UNSUPPORTED_ACTION")
                    }
                }

                else -> {
                    return result(false, "UNSUPPORTED_ACTION")
                }
            }
        return result(ok, if (ok) null else "NOT_DISPATCHED").apply { addProperty("backend", "ime") }
    }

    private fun text(input: JsonObject) = input["text"].asString.also { require(it.length <= 32000) }
}
