package dev.reinkit.core

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull

class EditorFocusTest {
    private val current =
        """
        mCurFocusedWindow=android.os.BinderProxy@a
        mCurTokenDisplayId=0
        mCurSeq=2
        StartInput #1:
          inputType=0x1 fieldId=0x3
        Input method client state for android.view.inputmethod.InputMethodManager@a:
          mActive=true mBindSequence=2
          mCurrentEditorInfo:
            inputType=0x100001 imeOptions=0x3
            initialSelStart=2
            packageName=sample.editor fieldId=3
        Input method service state for sample.ime:
        """.trimIndent()

    @Test fun tracksOnlyTheSameActiveEditorAcrossImeChanges() {
        val id = assertNotNull(EditorFocus.read(current))
        assertEquals(id, EditorFocus.read(current.replace("initialSelStart=2", "initialSelStart=5")))
        for (key in listOf("fieldId=3", "BinderProxy@a", "sample.editor")) {
            assertNotEquals(id, EditorFocus.read(current.replace(key, key + "1")))
        }
    }

    @Test fun android17RequiresOneFocusedWindowOnTheMainDisplay() {
        val modern =
            current
                .replace("mCurFocusedWindow=", "mFocusedWindow=")
                .replace("mCurTokenDisplayId=0", "mFocusedWindowClient=ClientState{mSelfReportedDisplayId=0}")
                .replace("mBindSequence=", "mCurBindState.mBindSequence=")
        assertNotNull(EditorFocus.read(modern))
        assertNull(EditorFocus.read(modern.replace("mSelfReportedDisplayId=0", "mSelfReportedDisplayId=1")))
        assertNull(EditorFocus.read("mFocusedWindow=android.os.BinderProxy@b\n$modern"))
    }

    @Test fun tracksActiveFieldsRegardlessOfInputTypeAndRejectsStaleOrMissingEditors() {
        for (type in listOf("0", "81", "91", "e1", "12", "80081", "8")) {
            assertNotNull(EditorFocus.read(current.replace("100001", type)))
        }
        assertNull(EditorFocus.read(current.replace("mActive=true", "mActive=false")))
        assertNull(EditorFocus.read(current.replace("mBindSequence=2", "mBindSequence=1")))
        assertNull(EditorFocus.read(current.replace("DisplayId=0", "DisplayId=1")))
        assertNull(EditorFocus.read(current.substringBefore("mCurrentEditorInfo")))
        assertNull(EditorFocus.read(current.replace("mCurrentEditorInfo:", "mCurrentEditorInfo: null")))
    }
}
