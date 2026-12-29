package dev.reinkit.platform.ui

import android.accessibilityservice.AccessibilityServiceInfo
import android.graphics.Rect
import android.os.Build
import android.os.Bundle
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityWindowInfo
import com.google.gson.JsonArray
import com.google.gson.JsonObject
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Base64

internal fun JsonObject.string(key: String) = get(key)?.asString

fun result(
    ok: Boolean,
    reason: String? = null,
) = JsonObject().apply {
    addProperty("ok", ok)
    if (reason != null) addProperty("code", reason)
}

@Suppress("DEPRECATION")
class NodeAccess(
    private val backend: String,
    private val serviceInfo: () -> AccessibilityServiceInfo?,
    private val configure: (AccessibilityServiceInfo) -> Unit,
    private val root: () -> AccessibilityNodeInfo?,
    private val windows: (Int) -> List<AccessibilityWindowInfo>,
) {
    // References are opaque to callers and recomputed from a fresh traversal before every write.
    private val salt = ByteArray(32).also { SecureRandom().nextBytes(it) }
    private val expandedPrefix = "$backend-full."
    private var restorePending = false

    private fun includeUnimportant(include: Boolean) {
        val info = checkNotNull(serviceInfo())
        val bit = AccessibilityServiceInfo.FLAG_INCLUDE_NOT_IMPORTANT_VIEWS
        info.flags = if (include) info.flags or bit else info.flags and bit.inv()
        configure(info)
        check((checkNotNull(serviceInfo()).flags and bit != 0) == include)
    }

    // Android's flag belongs to the whole service. Serialize each traversal, including
    // ref validation, and never keep a non-default policy while a wait is sleeping.
    @Synchronized
    fun invoke(
        method: String,
        params: JsonObject,
    ): JsonObject {
        val target = params.string("ref") ?: params.getAsJsonObject("target")?.string("ref")
        val expanded = if (method == "ui.tree") params["compact"]?.asBoolean == false else target?.startsWith(expandedPrefix) == true
        if (restorePending) {
            includeUnimportant(false)
            restorePending = false
        }
        if (!expanded) return traverse(method, params, target, false)
        try {
            restorePending = true
            includeUnimportant(true)
            return traverse(method, params, target, true)
        } finally {
            includeUnimportant(false)
            restorePending = false
        }
    }

    private fun traverse(
        method: String,
        params: JsonObject,
        target: String?,
        expanded: Boolean,
    ): JsonObject {
        val surface = params.string("surfaceId") ?: "main"
        val display = if (surface == "main") 0 else surface.removePrefix("display:").toInt()
        require(display >= 0 && (surface == "main" || surface == "display:$display"))
        val all = params["allWindows"]?.asBoolean == true || display != 0
        val tree = method == "ui.tree" || method == "ui.windows"
        val textFocus = method == "typeText" && target == null
        if (!tree && !textFocus && target == null) return result(false, "REF_REQUIRED")
        val nodes = JsonArray()
        val metadata = JsonArray()
        val response = result(true)
        val digest = MessageDigest.getInstance("SHA-256")
        var budget = 120000
        var visited = 0
        var truncated = false
        var action: JsonObject? = null
        var hasRoot = false

        fun visit(
            node: AccessibilityNodeInfo,
            path: String,
            parent: String?,
            depth: Int,
            secure: Boolean,
        ) {
            try {
                if (++visited > 500 || depth > 48 || budget <= 0) {
                    truncated = true
                    return
                }
                val redacted = secure || node.isPassword || (Build.VERSION.SDK_INT >= 34 && node.isAccessibilityDataSensitive)
                val row = describe(node, depth, redacted)
                digest.update(salt)
                if (expanded) digest.update(1.toByte())
                digest.update("$display/$path/$parent/${node.hashCode()}/".toByteArray())
                val hash = digest.digest(row.toString().toByteArray()).copyOf(15)
                val ref = (if (expanded) expandedPrefix else "$backend-") + Base64.getUrlEncoder().withoutPadding().encodeToString(hash)
                if (!tree && (ref == target || (textFocus && node.isFocused && node.isEditable))) {
                    action =
                        when {
                            redacted -> result(false, "SENSITIVE_NODE")

                            !node.isVisibleToUser ||
                                !node.isEnabled ||
                                !node.refresh() ||
                                describe(
                                    node,
                                    depth,
                                    false,
                                ) != row -> result(false, "STALE_NODE")

                            else -> perform(node, method, params)
                        }
                    return
                }
                row.addProperty("ref", ref)
                if (parent != null) row.addProperty("parent", parent)
                budget -= row.toString().length + 1
                if (budget < 0) {
                    truncated = true
                    return
                }
                if (tree) nodes.add(row)
                for (i in 0 until node.childCount.coerceAtMost(500)) {
                    if (visited >= 500 || budget <= 0 || action != null) {
                        truncated = action == null
                        break
                    }
                    val child =
                        if (expanded && Build.VERSION.SDK_INT >= 33) {
                            // Complete prefetch before restoring the default service flags.
                            node.getChild(
                                i,
                                AccessibilityNodeInfo.FLAG_PREFETCH_DESCENDANTS_HYBRID or
                                    AccessibilityNodeInfo.FLAG_PREFETCH_UNINTERRUPTIBLE,
                            )
                        } else {
                            node.getChild(i)
                        }
                    child?.let { visit(it, "$path.$i", ref, depth + 1, redacted) }
                }
                if (node.childCount > 500) truncated = true
                if (expanded && depth == 0 && Build.VERSION.SDK_INT in 31..32) {
                    // Android 12 prefetches descendants asynchronously without a public opt-out.
                    // Refresh the root without prefetch before the flag change clears the cache.
                    // Only the round trip matters here, the root may already have disappeared.
                    node.refresh()
                }
            } finally {
                node.recycle()
            }
        }
        if (all || method == "ui.windows") {
            val list = windows(display)
            if (list.size > 64) truncated = true
            try {
                for (w in list.take(64)) {
                    val rect = Rect()
                    w.getBoundsInScreen(rect)
                    metadata.add(
                        JsonObject().apply {
                            addProperty("windowId", w.id)
                            addProperty("type", w.type)
                            addProperty("layer", w.layer)
                            addProperty("active", w.isActive)
                            addProperty("focused", w.isFocused)
                            addProperty("ime", w.type == AccessibilityWindowInfo.TYPE_INPUT_METHOD)
                            add("bounds", bounds(rect))
                        },
                    )
                    if (action == null && method != "ui.windows" && (tree || w.isActive)) {
                        val windowRoot = if (expanded && Build.VERSION.SDK_INT >= 33) w.getRoot(0) else w.root
                        windowRoot?.let {
                            hasRoot = true
                            visit(it, w.id.toString(), null, 0, false)
                        }
                    }
                }
            } finally {
                list.forEach { it.recycle() }
            }
        } else {
            val active =
                if (expanded && Build.VERSION.SDK_INT >= 33) {
                    // UiAutomation.rootInActiveWindow always starts an asynchronous prefetch.
                    val list = windows(display)
                    try {
                        list.singleOrNull { it.isActive }?.getRoot(0)
                    } finally {
                        list.forEach { it.recycle() }
                    }
                } else {
                    root()
                }
            active?.let {
                hasRoot = true
                visit(it, it.windowId.toString(), null, 0, false)
            }
        }
        if (!tree) return action ?: result(false, if (textFocus) "NO_EDITOR" else "STALE_NODE")
        if (!hasRoot && method != "ui.windows") return result(false, "NO_WINDOW")
        response.addProperty("backend", backend)
        if (method == "ui.tree" && params.has("compact")) response.addProperty("compact", !expanded)
        response.add("nodes", nodes)
        response.add("windows", metadata)
        response.addProperty("truncated", truncated)
        return response
    }

    private fun bounds(rect: Rect) =
        JsonArray().apply {
            add(rect.left)
            add(rect.top)
            add(rect.right)
            add(rect.bottom)
        }

    private fun describe(
        n: AccessibilityNodeInfo,
        depth: Int,
        redacted: Boolean,
    ): JsonObject {
        val clazz =
            n.className
                ?.toString()
                .orEmpty()
                .take(180)
        val role =
            when {
                n.isEditable -> "editable"
                n.isCheckable -> "checkbox"
                clazz.endsWith("Button") -> "button"
                n.isScrollable -> "list"
                clazz.endsWith("ImageView") -> "image"
                n.isClickable -> "button"
                clazz.endsWith("TextView") -> "text"
                else -> "group"
            }
        val rect = Rect()
        n.getBoundsInScreen(rect)
        val text =
            if (redacted) {
                ""
            } else {
                n.text
                    ?.toString()
                    .orEmpty()
                    .take(512)
            }
        val desc =
            if (redacted) {
                ""
            } else {
                n.contentDescription
                    ?.toString()
                    .orEmpty()
                    .take(512)
            }
        return JsonObject().apply {
            addProperty("windowId", n.windowId)
            addProperty(
                "package",
                n.packageName
                    ?.toString()
                    ?.take(200)
                    .orEmpty(),
            )
            addProperty("depth", depth)
            addProperty("role", role)
            addProperty("className", clazz)
            addProperty("id", n.viewIdResourceName?.take(280).orEmpty())
            addProperty("text", text)
            addProperty("description", desc)
            addProperty("name", desc.ifEmpty { text })
            add("bounds", bounds(rect))
            addProperty("sensitive", redacted)
            addProperty("focused", n.isFocused)
            addProperty("accessibilityFocused", n.isAccessibilityFocused)
            addProperty("clickable", n.isClickable)
            addProperty("longClickable", n.isLongClickable)
            addProperty("editable", n.isEditable)
            addProperty("scrollable", n.isScrollable)
            addProperty("enabled", n.isEnabled)
            addProperty("visible", n.isVisibleToUser)
            addProperty("selected", n.isSelected)
            addProperty("checked", n.isChecked)
        }
    }

    private fun perform(
        node: AccessibilityNodeInfo,
        method: String,
        params: JsonObject,
    ): JsonObject {
        val ok =
            when (method) {
                "ui.activate", "activate" -> {
                    node.performAction(AccessibilityNodeInfo.ACTION_CLICK)
                }

                "ui.longClick" -> {
                    node.performAction(AccessibilityNodeInfo.ACTION_LONG_CLICK)
                }

                "ui.focus" -> {
                    node.performAction(AccessibilityNodeInfo.ACTION_FOCUS)
                }

                "ui.clearFocus" -> {
                    node.performAction(AccessibilityNodeInfo.ACTION_CLEAR_FOCUS)
                }

                "ui.scroll" -> {
                    node.performAction(
                        when (params.string("direction") ?: "forward") {
                            "forward" -> AccessibilityNodeInfo.ACTION_SCROLL_FORWARD
                            "backward" -> AccessibilityNodeInfo.ACTION_SCROLL_BACKWARD
                            else -> throw IllegalArgumentException("direction")
                        },
                    )
                }

                "ui.check" -> {
                    node.isCheckable &&
                        (node.isChecked == params["checked"].asBoolean || node.performAction(AccessibilityNodeInfo.ACTION_CLICK))
                }

                "typeText", "ui.setText" -> {
                    val text = requireNotNull(params.string("text"))
                    require(text.length <= 32000)
                    node.isEditable &&
                        node.performAction(
                            AccessibilityNodeInfo.ACTION_SET_TEXT,
                            Bundle().apply {
                                putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, text)
                            },
                        )
                }

                else -> {
                    return result(false, "UNSUPPORTED_ACTION")
                }
            }
        return result(ok, if (ok) null else "NOT_DISPATCHED").apply { addProperty("backend", backend) }
    }
}
