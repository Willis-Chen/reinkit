package dev.reinkit.shell

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith

class CompanionIdentityTest {
    private val signer = arrayOf("fixture-A")

    private fun checkPair(
        installed: Array<String>? = signer,
        parsed: Boolean = false,
        archive: Array<String>? = null,
        version: Long = BuildConfig.VERSION_CODE.toLong(),
        name: String? = BuildConfig.VERSION_NAME,
        verify: () -> Array<String>? = { signer },
    ) = verifyCompanionIdentity(installed, parsed, archive, version, name, verify)

    @Test fun onlyMissingArchiveUsesThePlatformVerifier() {
        var checks = 0
        val verify = {
            checks++
            signer
        }
        checkPair(parsed = true, archive = signer, verify = verify)
        assertFailsWith<AndroidProvider.SignerUnavailable> { checkPair(parsed = true, verify = verify) }
        assertFailsWith<AndroidProvider.SignerMismatch> {
            checkPair(parsed = true, archive = arrayOf("fixture-B"), verify = verify)
        }
        assertEquals(0, checks)
        checkPair(verify = verify)
        assertEquals(1, checks)
    }

    @Test fun cannotRegisterAnUnverifiedOrIncompatibleCompanion() {
        for (signers in listOf(null, emptyArray(), arrayOf("fixture-A", "fixture-B"))) {
            assertFailsWith<AndroidProvider.SignerUnavailable> { checkPair(installed = signers) }
            assertFailsWith<AndroidProvider.SignerUnavailable> { checkPair { signers } }
        }
        assertFailsWith<AndroidProvider.SignerUnavailable> { checkPair { throw NoSuchMethodException() } }
        assertFailsWith<AndroidProvider.SignerMismatch> { checkPair { arrayOf("fixture-B") } }
        assertFailsWith<AndroidProvider.VersionMismatch> { checkPair(version = BuildConfig.VERSION_CODE.toLong() + 1) }
        assertFailsWith<AndroidProvider.VersionMismatch> { checkPair(name = null) }
    }
}
