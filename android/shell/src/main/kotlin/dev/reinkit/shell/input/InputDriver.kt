package dev.reinkit.shell.input

import android.content.Context
import android.hardware.input.InputManager
import android.os.SystemClock
import android.view.InputDevice
import android.view.InputEvent
import android.view.KeyCharacterMap
import android.view.KeyEvent
import android.view.MotionEvent
import com.google.gson.JsonObject
import dev.reinkit.core.Rejection
import dev.reinkit.core.Surface
import dev.reinkit.platform.int
import dev.reinkit.platform.text

/** Confined to the single input thread. Held contacts never cross writer epochs. */
internal class InputDriver(
    private val context: Context,
) {
    companion object {
        val keyboardKeys =
            mapOf(
                "Enter" to KeyEvent.KEYCODE_ENTER,
                "Backspace" to KeyEvent.KEYCODE_DEL,
                "Delete" to KeyEvent.KEYCODE_FORWARD_DEL,
                "Tab" to KeyEvent.KEYCODE_TAB,
                "ArrowLeft" to KeyEvent.KEYCODE_DPAD_LEFT,
                "ArrowRight" to KeyEvent.KEYCODE_DPAD_RIGHT,
                "ArrowUp" to KeyEvent.KEYCODE_DPAD_UP,
                "ArrowDown" to KeyEvent.KEYCODE_DPAD_DOWN,
                "Home" to KeyEvent.KEYCODE_MOVE_HOME,
                "End" to KeyEvent.KEYCODE_MOVE_END,
                "PageUp" to KeyEvent.KEYCODE_PAGE_UP,
                "PageDown" to KeyEvent.KEYCODE_PAGE_DOWN,
                "Space" to KeyEvent.KEYCODE_SPACE,
                "Escape" to KeyEvent.KEYCODE_ESCAPE,
            )
    }

    private val input = checkNotNull(context.getSystemService(InputManager::class.java))
    private val inject by lazy { input.javaClass.getMethod("injectInputEvent", InputEvent::class.java, Int::class.java) }
    private val clip by lazy { ShellClipboard() }
    private var surface: Surface? = null
    var injected = 0L
        private set
    private var downTime = 0L
    private val contacts = linkedMapOf<Int, Pair<Int, Int>>()
    private val keys = linkedMapOf<Int, Long>()
    private val now get() = SystemClock.uptimeMillis()

    private fun send(event: InputEvent) {
        try {
            val display = surface?.id ?: "main"
            if (display !=
                "main"
            ) {
                InputEvent::class.java.getMethod("setDisplayId", Int::class.java).invoke(event, display.substringAfter(':').toInt())
            }
            if (inject.invoke(input, event, 1) != true) throw Rejection("INJECTION_FAILED")
            injected++
        } finally {
            if (event is MotionEvent) event.recycle()
        }
    }

    fun clipboard(): String? = clip.read()

    fun copy(text: String) = clip.write(text)

    private fun motion(
        action: Int,
        scrollX: Float = 0f,
        scrollY: Float = 0f,
    ) {
        val mouse = action == MotionEvent.ACTION_SCROLL
        val props =
            contacts.keys
                .map { n ->
                    MotionEvent.PointerProperties().apply {
                        id = n
                        toolType = if (mouse) MotionEvent.TOOL_TYPE_MOUSE else MotionEvent.TOOL_TYPE_FINGER
                    }
                }.toTypedArray()
        val coords =
            contacts.values
                .map { point ->
                    MotionEvent.PointerCoords().apply {
                        x = point.first.toFloat()
                        y = point.second.toFloat()
                        pressure = 1f
                        size = 1f
                        if (mouse) {
                            setAxisValue(MotionEvent.AXIS_HSCROLL, scrollX)
                            setAxisValue(MotionEvent.AXIS_VSCROLL, scrollY)
                        }
                    }
                }.toTypedArray()
        send(
            MotionEvent.obtain(
                downTime,
                now,
                action,
                contacts.size,
                props,
                coords,
                0,
                0,
                1f,
                1f,
                0,
                0,
                if (mouse) InputDevice.SOURCE_MOUSE else InputDevice.SOURCE_TOUCHSCREEN,
                0,
            ),
        )
    }

    private fun point(p: JsonObject): Pair<Int, Int> {
        val target = checkNotNull(surface)
        return p.int("x", 0 until target.width) to p.int("y", 0 until target.height)
    }

    private fun touch(
        id: Int,
        phase: String,
        xy: Pair<Int, Int>,
    ) {
        val down = phase == "down"
        require((id in contacts) != down && phase in setOf("down", "move", "up"))
        if (down && contacts.isEmpty()) downTime = now
        contacts[id] = xy
        val index = contacts.keys.indexOf(id) shl MotionEvent.ACTION_POINTER_INDEX_SHIFT
        motion(
            when {
                phase == "move" -> MotionEvent.ACTION_MOVE
                down && contacts.size == 1 -> MotionEvent.ACTION_DOWN
                down -> MotionEvent.ACTION_POINTER_DOWN or index
                contacts.size == 1 -> MotionEvent.ACTION_UP
                else -> MotionEvent.ACTION_POINTER_UP or index
            },
        )
        if (phase == "up") contacts.remove(id)
    }

    private fun key(
        code: Int,
        down: Boolean,
    ) {
        require(code > 0 && code <= KeyEvent.getMaxKeyCode() && (code in keys) != down)
        if (down) keys[code] = now
        val meta =
            keys.keys.fold(0) { mask, k ->
                mask or
                    when (k) {
                        113, 114 -> KeyEvent.META_CTRL_ON
                        57, 58 -> KeyEvent.META_ALT_ON
                        59, 60 -> KeyEvent.META_SHIFT_ON
                        117, 118 -> KeyEvent.META_META_ON
                        else -> 0
                    }
            }
        send(
            KeyEvent(
                checkNotNull(keys[code]),
                now,
                if (down) KeyEvent.ACTION_DOWN else KeyEvent.ACTION_UP,
                code,
                0,
                meta,
                KeyCharacterMap.VIRTUAL_KEYBOARD,
                0,
                0,
                InputDevice.SOURCE_KEYBOARD,
            ),
        )
        if (!down) keys.remove(code)
    }

    private fun chord(codes: List<Int>) {
        require(codes.size in 1..6 && codes.toSet().size == codes.size)
        codes.forEach { key(it, true) }
        codes.asReversed().forEach { key(it, false) }
    }

    fun release() {
        try {
            if (contacts.isNotEmpty()) motion(MotionEvent.ACTION_CANCEL)
        } finally {
            contacts.clear()
            keys.keys.toList().asReversed().forEach { code ->
                try {
                    key(code, false)
                } catch (
                    e: Exception,
                ) {
                    android.util.Log.w("ReinKitInput", "Release failed: ${e.javaClass.simpleName}")
                }
            }
            keys.clear()
            surface = null
        }
    }

    fun execute(
        type: String,
        p: JsonObject,
        target: Surface,
        checkActive: () -> Unit,
    ) {
        if (target != surface) {
            release()
            surface = target
        }

        fun pause(ms: Int) {
            val end = now + ms
            while (now < end) {
                checkActive()
                Thread.sleep((end - now).coerceIn(0L, 10L))
            }
            checkActive()
        }
        checkActive()
        when (type) {
            "input.release" -> {
                release()
            }

            "input.gesture" -> {
                val plan =
                    dev.reinkit.core.Gesture
                        .plan(p.getAsJsonArray("steps"), contacts.keys, target)
                for (step in plan) {
                    pause(step.delayMs)
                    touch(step.id, step.phase, step.x to step.y)
                }
            }

            "tap", "input.tap", "input.longPress" -> {
                require(contacts.isEmpty())
                val xy = point(p.getAsJsonObject("target") ?: p)
                val count = p.int("count", 1..20, 1)
                val duration = p.int("durationMs", 0..10000, if (type == "input.longPress") 650 else 30)
                val interval = p.int("intervalMs", 0..2000, 80)
                require((duration + interval) * count <= 60000)
                repeat(count) { i ->
                    if (i > 0) pause(interval)
                    touch(0, "down", xy)
                    pause(duration)
                    touch(0, "up", xy)
                }
            }

            "swipe", "input.drag" -> {
                require(contacts.isEmpty())
                val a = point(p.getAsJsonObject("start"))
                val b = point(p.getAsJsonObject("end"))
                val duration = p.int("durationMs", 1..30000)
                val hold = if (type == "input.drag") p.int("holdMs", 0..3000, 600) else 0
                touch(0, "down", a)
                if (hold > 0) pause(hold)
                val start = now
                do {
                    pause(minOf(duration, 8))
                    val fraction = ((now - start).toDouble() / duration).coerceAtMost(1.0)
                    touch(
                        0,
                        "move",
                        (a.first + (b.first - a.first) * fraction).toInt() to (a.second + (b.second - a.second) * fraction).toInt(),
                    )
                } while (now - start < duration)
                touch(0, "up", b)
            }

            "input.scroll" -> {
                require(contacts.isEmpty())
                contacts[0] = point(p)
                downTime = now
                try {
                    motion(MotionEvent.ACTION_SCROLL, p.int("dx", -1000..1000, 0).toFloat(), p.int("dy", -1000..1000, 0).toFloat())
                } finally {
                    contacts.clear()
                }
            }

            "keyboard.press" -> {
                require(p.size() == 1)
                val code = keyboardKeys[p.text("key")] ?: throw Rejection("UNSUPPORTED_KEY")
                require(code !in keys)
                chord(listOf(code))
            }

            "input.key" -> {
                val codes =
                    p.getAsJsonArray("codes")?.map {
                        require(it.isJsonPrimitive && it.asJsonPrimitive.isNumber && it.asDouble == it.asInt.toDouble())
                        ;it.asInt
                    }
                        ?: listOf(p.int("code", 1..KeyEvent.getMaxKeyCode()))
                when (p.text("phase", "press")) {
                    "press" -> {
                        require(codes.all { it in 1..KeyEvent.getMaxKeyCode() && it !in keys })
                        chord(codes)
                    }

                    "down", "up" -> {
                        key(codes.single(), p.text("phase") == "down")
                    }

                    else -> {
                        throw IllegalArgumentException()
                    }
                }
            }

            "input.back" -> {
                chord(listOf(KeyEvent.KEYCODE_BACK))
            }

            "input.home" -> {
                chord(listOf(KeyEvent.KEYCODE_HOME))
            }

            "input.recents" -> {
                chord(listOf(KeyEvent.KEYCODE_APP_SWITCH))
            }

            "input.wake" -> {
                chord(listOf(KeyEvent.KEYCODE_WAKEUP))
            }

            "input.sleep" -> {
                chord(listOf(KeyEvent.KEYCODE_SLEEP))
            }

            "input.paste" -> {
                if (p.has("text")) copy(p.text("text"))
                chord(listOf(KeyEvent.KEYCODE_PASTE))
            }

            "input.keys" -> {
                val events =
                    KeyCharacterMap
                        .load(
                            KeyCharacterMap.VIRTUAL_KEYBOARD,
                        ).getEvents(p.text("text").also { require(it.length in 1..4096) }.toCharArray())
                        ?: throw Rejection("UNMAPPABLE_TEXT")
                events.forEach {
                    checkActive()
                    key(it.keyCode, it.action == KeyEvent.ACTION_DOWN)
                }
            }

            else -> {
                throw Rejection("CAPABILITY_UNAVAILABLE")
            }
        }
    }
}
