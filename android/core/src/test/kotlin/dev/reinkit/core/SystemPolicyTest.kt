package dev.reinkit.core

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith

class SystemPolicyTest {
    @Test fun rejectsUnsafeKeysAndOutOfBoundsValues() {
        SystemPolicy.validate("system.font_scale", "1.25")
        for ((key, value) in listOf(
            "secure.enabled_accessibility_services" to "1",
            "system.font_scale" to "NaN",
            "global.auto_time" to "-1",
            "system.screen_brightness" to "256",
            "system.time_12_24" to "12;id",
        )) {
            assertFailsWith<IllegalArgumentException> { SystemPolicy.validate(key, value) }
        }
        assertFailsWith<Rejection> { SystemPolicy.validate("secure.float_task_state", "0", "Other") }
        SystemPolicy.validate("secure.float_task_state", "0", "HONOR")
        assertEquals("ro.build.version.oplusrom", SystemPolicy.romProperty("Oppo"))
    }

    @Test fun excludesEmptyStagesAndHiddenTasksFromFullscreenTargets() {
        val dump = """
            * Task{a #41 type=standard visible=true mode=fullscreen sz=1}
            * Task{b #3 type=undefined visible=false mode=split-screen-primary sz=0}
            * Task{c #4 type=undefined visible=false mode=split-screen-secondary sz=0}
            * Task{d #6 type=undefined visible=false mode=multi-window sz=0}
            * Task{e #7 type=undefined visible=false mode=multi-window sz=0}
            * Task{a #11 type=standard visible=false mode=pinned sz=1}
            * Task{b #12 type=standard visible=true mode=freeform sz=0}
        """
        assertEquals(emptyList(), SystemPolicy.splitTasks(dump))
        val split = "Task{a #42 type=standard visible=true mode=multi-window sz=1}"
        assertEquals(listOf(SystemPolicy.WindowTask(42, "multi-window")), SystemPolicy.windowTasks("$dump\n$split\n$split"))
    }

    @Test fun parsesOnlyRecognizedShellData() {
        assertEquals(listOf("a.b/.Ime"), SystemPolicy.inputMethods("warning\na.b/.Ime\na.b/.Ime\n-c/b"))
        assertEquals(false, SystemPolicy.visibleIme("   mInputShown=false"))
        assertEquals(null, SystemPolicy.visibleIme("no service"))
        assertEquals(
            listOf(21, 34),
            SystemPolicy.splitTasks("Task{123 #21 mode=freeform}\nStack #34 hwMultiwindow-freeform\nTask{a #22 mode=fullscreen}"),
        )
    }
}
