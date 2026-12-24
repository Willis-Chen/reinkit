package dev.reinkit.ipc;

import android.os.ParcelFileDescriptor;

interface IAudioBridge {
    String status();
    String routes();
    String prepare(String capability, int uid);
    void open(String handle, String capability, int uid, int sampleRate, int channels, in ParcelFileDescriptor output);
    void start(String handle);
    void close(String handle);
    void play(in byte[] pcm, int sampleRate, int channels);
}
