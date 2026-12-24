package dev.reinkit.shell

import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit

// Preserve parallelism during a burst, but release idle stacks after the last viewer leaves.
internal fun idleWorkerPool(
    workers: Int,
    capacity: Int,
    idleMs: Long = 10_000,
): ThreadPoolExecutor =
    ThreadPoolExecutor(workers, workers, idleMs, TimeUnit.MILLISECONDS, ArrayBlockingQueue(capacity))
        .apply { allowCoreThreadTimeOut(true) }
