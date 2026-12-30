package dev.reinkit.ipc;

import android.os.ParcelFileDescriptor;
import dev.reinkit.ipc.IAudioBridge;

interface IAppCapabilities {
    IAudioBridge audio();
    String ui(String operation, String params);
    String platform(String operation, String params);
    oneway void probe(long generation, String runtimeId, long sequence);
    ParcelFileDescriptor readUi(String operation, String params);
}
