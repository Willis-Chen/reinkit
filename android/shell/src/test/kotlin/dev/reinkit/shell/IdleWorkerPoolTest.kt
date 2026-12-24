package dev.reinkit.shell

import java.util.concurrent.CountDownLatch
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.TimeUnit
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue

class IdleWorkerPoolTest {
    @Test
    fun workersDrainAndRestartWithoutChangingTheQueueLimit() {
        val pool = idleWorkerPool(2, 1, idleMs = 50)
        val started = CountDownLatch(2)
        val gate = CountDownLatch(1)
        try {
            repeat(2) {
                pool.execute {
                    started.countDown()
                    gate.await()
                }
            }
            assertTrue(started.await(5, TimeUnit.SECONDS))
            val queued = pool.submit<Int> { 42 }
            assertFailsWith<RejectedExecutionException> { pool.execute {} }
            gate.countDown()
            assertEquals(42, queued.get(5, TimeUnit.SECONDS))
            val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5)
            while (pool.poolSize > 0 && System.nanoTime() < deadline) Thread.sleep(10)
            assertEquals(0, pool.poolSize)
            assertEquals(43, pool.submit<Int> { 43 }.get(5, TimeUnit.SECONDS))
        } finally {
            gate.countDown()
            pool.shutdownNow()
        }
    }
}
