package dev.reinkit.ipc;

import dev.reinkit.ipc.IAppCapabilities;

// Issued only to the signed Companion. Never pass this handle to other apps.
interface IRuntimeBridge {
    long registerProvider(String challenge, IAppCapabilities provider);
    oneway void uiEvent(long generation, String eventJson);
    oneway void acknowledge(long generation, String runtimeId, long sequence);
}
