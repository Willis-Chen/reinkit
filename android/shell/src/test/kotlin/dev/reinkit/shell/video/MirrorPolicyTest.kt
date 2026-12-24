package dev.reinkit.shell.video

import java.io.Closeable
import java.lang.reflect.InvocationTargetException
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertSame

class MirrorPolicyTest {
    private val mirror = Closeable {}

    @Test
    fun releaseBuildsThroughAndroid11PreferSecureLegacyMirrors() {
        for (sdk in 26..30) {
            val result = attachMirror(sdk, "REL", { null }, { secure -> if (secure) mirror else null }, { throw it })
            assertSame(mirror, result)
        }
    }

    @Test
    fun previewAndNewerOnlyUseOrdinaryMirrors() {
        for (sdk in 30..37) {
            var fallback = 0
            val result =
                attachMirror(sdk, if (sdk == 30) "S" else "REL", { null }, { secure ->
                    check(!secure)
                    mirror
                }, { fallback++ })
            assertSame(mirror, result)
            assertEquals(1, fallback)
        }
    }

    @Test
    fun failuresTryOtherBackendOnce() {
        val failure = InvocationTargetException(IllegalStateException())
        assertSame(mirror, attachMirror(29, "REL", { mirror }, { throw failure }, { assertSame(failure, it) }))
        val last =
            assertFailsWith<NoSuchMethodException> {
                attachMirror(31, "REL", { throw failure }, { throw NoSuchMethodException() }, {})
            }
        assertSame(failure, last.suppressed.single())
    }

    @Test
    fun noRetryOnPermissionDenial() {
        assertFailsWith<SecurityException> {
            attachMirror(30, "REL", { error("must not retry") }, { throw InvocationTargetException(SecurityException()) }, { throw it })
        }
    }
}
