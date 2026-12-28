package dev.reinkit.companion.ui

import android.app.Activity
import android.app.AlertDialog
import android.graphics.Color
import android.os.Bundle
import android.text.Editable
import android.text.InputType
import android.text.TextWatcher
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.View
import android.view.WindowManager
import android.view.inputmethod.EditorInfo
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.TextView
import java.io.File

/** A real Activity receiving framework input. Persist counts only, never key codes or field contents. */
class UiFixtureActivity : Activity() {
    private val counters = "click down move up cancel pointers keys wheel edits action".split(" ").associateWith { 0 }.toMutableMap()
    private lateinit var label: TextView
    private var feedback: View? = null
    private val publish =
        Runnable {
            val summary = counters.entries.joinToString(" ")
            label.text = summary
            File(filesDir, "reinkit-counters.txt").writeText(summary)
        }

    private fun count(name: String) {
        counters[name] = counters.getValue(name) + 1
        if (name == "up") feedback?.setBackgroundColor(if (counters.getValue(name) % 2 == 0) Color.WHITE else Color.BLACK)
        label.removeCallbacks(publish)
        label.postDelayed(publish, 32)
    }

    override fun onCreate(state: Bundle?) {
        super.onCreate(state)
        val secure = intent.getBooleanExtra("secure", false)
        if (secure) window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        val panel =
            LinearLayout(this).apply {
                orientation = LinearLayout.VERTICAL
                // A distinct gray marker distinguishes a fresh secure frame from a stale ordinary frame.
                if (intent.hasExtra("secure")) setBackgroundColor(if (secure) Color.GRAY else Color.WHITE)
                setPadding(32, 128, 32, 32)
                isFocusableInTouchMode = true
            }
        label = TextView(this).apply { contentDescription = "ReinKit counters" }
        panel.addView(label)
        val mode = intent.getStringExtra("editor")
        val expectedAction =
            when (mode) {
                "send", "chat" -> EditorInfo.IME_ACTION_SEND
                "go" -> EditorInfo.IME_ACTION_GO
                "next" -> EditorInfo.IME_ACTION_NEXT
                "previous" -> EditorInfo.IME_ACTION_PREVIOUS
                "done" -> EditorInfo.IME_ACTION_DONE
                "multiline" -> EditorInfo.IME_ACTION_NONE
                "custom" -> 42
                else -> EditorInfo.IME_ACTION_SEARCH
            }
        val field =
            EditText(this).apply {
                hint = "ReinKit editor"
                contentDescription = "ReinKit editor"
                setSingleLine(mode != "multiline" && mode != "chat")
                if (mode == "number") inputType = InputType.TYPE_CLASS_NUMBER
                if (mode == "password") inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD
                if (mode == "custom") setImeActionLabel("确认", expectedAction)
                imeOptions =
                    when (mode) {
                        "custom" -> EditorInfo.IME_ACTION_UNSPECIFIED
                        "chat" -> expectedAction or EditorInfo.IME_FLAG_NO_ENTER_ACTION
                        else -> expectedAction
                    }
                addTextChangedListener(
                    object : TextWatcher {
                        override fun afterTextChanged(text: Editable?) = count("edits")

                        override fun beforeTextChanged(
                            s: CharSequence?,
                            start: Int,
                            count: Int,
                            after: Int,
                        ) = Unit

                        override fun onTextChanged(
                            s: CharSequence?,
                            start: Int,
                            before: Int,
                            count: Int,
                        ) = Unit
                    },
                )
                setOnEditorActionListener { _, id, _ ->
                    if (mode == null || id == expectedAction) count("action")
                    true
                }
            }
        if (mode == "unlisted") field.importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
        panel.addView(field)
        if (mode == "pair") {
            panel.addView(
                EditText(this).apply {
                    contentDescription = "Second editor"
                    setSingleLine()
                },
            )
        }
        panel.addView(
            Button(this).apply {
                contentDescription = "ReinKit button"
                text = contentDescription
                setOnClickListener { count("click") }
            },
        )
        panel.addView(
            Button(this).apply {
                contentDescription = "ReinKit dialog"
                text = contentDescription
                setOnClickListener {
                    AlertDialog
                        .Builder(this@UiFixtureActivity)
                        .setMessage("ReinKit popup")
                        .setPositiveButton("Proceed") { _, _ -> count("click") }
                        .show()
                }
            },
        )
        if (intent.getStringExtra("motion") == "feedback") {
            feedback = panel
            panel.setBackgroundColor(Color.WHITE)
        }
        if (intent.getStringExtra("motion") == "wall") {
            // Keep producing frames even after the gesture counters have settled.
            val steps = intent.getIntExtra("motionSeconds", 60).coerceIn(1, 7800) * 25
            val marker =
                View(this).apply {
                    contentDescription = "ReinKit motion"
                    setBackgroundColor(Color.BLUE)
                }
            panel.addView(marker, 100, 80)
            marker.post(
                object : Runnable {
                    var step = 0

                    override fun run() {
                        if (!marker.isShown || step >= steps) return
                        marker.translationX = (panel.width - 180) * (step++ % 40) / 40f
                        marker.postDelayed(this, 40)
                    }
                },
            )
        }
        if (intent.getStringExtra("motion") == "scroll") {
            val rows = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
            repeat(80) { index ->
                rows.addView(
                    TextView(this).apply {
                        contentDescription = "Row $index"
                        height = 120
                    },
                )
            }
            panel.addView(android.widget.ScrollView(this).apply { addView(rows) })
        }
        setContentView(panel)
        if (mode == "unlisted") field.requestFocus()
        publish.run()
    }

    override fun dispatchTouchEvent(event: MotionEvent): Boolean {
        counters["pointers"] = maxOf(counters.getValue("pointers"), event.pointerCount)
        when (event.actionMasked) {
            MotionEvent.ACTION_DOWN, MotionEvent.ACTION_POINTER_DOWN -> count("down")
            MotionEvent.ACTION_UP, MotionEvent.ACTION_POINTER_UP -> count("up")
            MotionEvent.ACTION_MOVE -> count("move")
            MotionEvent.ACTION_CANCEL -> count("cancel")
        }
        return super.dispatchTouchEvent(event)
    }

    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        if (event.action == KeyEvent.ACTION_DOWN) {
            count("keys")
            android.util.Log.i("ReinKitFixture", "Key received ${counters["keys"]}")
        }
        return super.dispatchKeyEvent(event)
    }

    override fun dispatchGenericMotionEvent(event: MotionEvent): Boolean {
        if (event.actionMasked == MotionEvent.ACTION_SCROLL) count("wheel")
        return super.dispatchGenericMotionEvent(event)
    }
}
