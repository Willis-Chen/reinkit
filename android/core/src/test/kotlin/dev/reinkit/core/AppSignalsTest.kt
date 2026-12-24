package dev.reinkit.core

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull

class AppSignalsTest {
    @Test fun foregroundAcrossVersions() {
        val target = AppSignals.Foreground("org.test", ".Main")
        assertEquals(target, AppSignals.foreground("mResumedActivity: ActivityRecord{a2 u0 org.test/.Main t2}"))
        assertEquals(target, AppSignals.foreground("topResumedActivity=ActivityRecord{b3 u0 org.test/.Main t3}"))
        assertEquals(target, AppSignals.foreground("mCurrentFocus=Window{a8 u0 org.test/.Main}"))
        assertNull(AppSignals.foreground("topResumedActivity=ActivityRecord{b3 u11 org.test/.Main t3}"))
    }

    @Test fun focusedWindowAndTopActivityAreIndependent() {
        val dump = """
            mResumedActivity: ActivityRecord{a u0 org.left/.Page t1}
            topResumedActivity=ActivityRecord{b u0 org.right/.Main t2}
            mCurrentFocus=Window{c u0 org.popup/.Dialog}
        """
        assertEquals("org.right", AppSignals.foreground(dump)?.packageName)
        assertEquals("org.popup", AppSignals.focusedWindow(dump)?.packageName)
        assertNull(AppSignals.focusedWindow("mCurrentFocus=null\nmFocusedApp=ActivityRecord{a u0 org.left/.Page}"))
    }

    @Test fun parseOnlySanitizedEventMetadata() {
        fun entry(msg: String) = AppSignals.parse("    1700000000.500   452   557 I $msg")
        assertEquals(
            AppSignals.Signal("foreground", "org.test", 1700000000500, activity = ".Main"),
            entry("wm_resume_activity: [0,154,2,org.test/.Main]"),
        )
        assertEquals(
            AppSignals.Signal("crash", "org.test", 1700000000500, 123),
            entry("am_crash: [0,123,org.test:proc,0,exception,private message]"),
        )
        assertEquals("foreground", entry("am_set_resumed_activity: [0,org.test/.Main,minimalResumeActivityLocked]")?.kind)
        assertEquals("exit", entry("am_kill: [0,123,org.test:aux,0,stop]")?.kind)
        assertEquals("anr", entry("am_anr: [0,123,org.test,0,private content]")?.kind)
        assertNull(entry("am_crash: [10,123,org.test,0,exception]"))
        assertNull(entry("app: [0,12,unexpected]"))
    }

    @Test fun rejectCommandAndComponentAmbiguity() {
        assertEquals("org.test/.Main", AppSignals.component("org.test", ".Main"))
        for (value in listOf("--user", "org.app;id", "bad name", "org.app/.Root", "..")) {
            assertFailsWith<IllegalArgumentException> { AppSignals.pkg(value) }
            assertFailsWith<IllegalArgumentException> { AppSignals.component("org.test", value) }
        }
    }
}
