import com.huawei.hosscrcpy.api.HosRemoteConfig;
import com.huawei.hosscrcpy.api.HosRemoteDevice;
import com.huawei.hosscrcpy.api.ScreenCapCallback;
import java.io.DataOutputStream;
import java.io.FileDescriptor;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.io.PrintStream;
import java.nio.ByteBuffer;

/** One explicitly authorized vendor capture. stdout carries only framed H.264 access units. */
public final class HarmonyCapture implements ScreenCapCallback {
    private final DataOutputStream out = new DataOutputStream(new FileOutputStream(FileDescriptor.out));
    private final HosRemoteDevice device;
    private volatile boolean failed;

    private HarmonyCapture(String[] args) {
        HosRemoteConfig config = new HosRemoteConfig(args[0]);
        config.setHdcPath(args[1]);
        config.setIp("127.0.0.1");
        config.setHdcPort(args[2]);
        config.setScale(Integer.parseInt(args[3]));
        config.setFrameRate(Integer.parseInt(args[4]));
        config.setBitRate(Integer.parseInt(args[5]));
        config.setRepeatInterval(Integer.parseInt(args[6]));
        config.setIFrameInterval(1000);
        device = new HosRemoteDevice(config);
    }

    @Override public synchronized void onData(ByteBuffer buffer) {
        if (failed) return;
        int size = buffer.remaining();
        if (size <= 0 || size > 8 * 1024 * 1024) {
            failed = true;
            return;
        }
        byte[] bytes = new byte[size];
        buffer.duplicate().get(bytes);
        try {
            out.writeInt(size);
            out.write(bytes);
            out.flush();
        } catch (IOException e) {
            failed = true;
        }
    }

    @Override public void onException(Throwable error) { failed = true; }
    @Override public void onReady() { device.requestIDRFrame(); }

    private void run() throws Exception {
        try {
            // Host reads the visible encoded size from the first H.264 SPS.
            device.startCaptureScreen(this);
            // The owner sends heartbeats. EOF (also on a host crash) revokes the worker.
            while (!failed) {
                int command = System.in.read();
                if (command == -1 || command == 0) break;
                if (command == 1) device.requestIDRFrame();
            }
        } finally {
            device.stopCaptureScreen();
        }
        if (failed) throw new IOException("Capture failed");
    }

    public static void main(String[] args) {
        System.setOut(new PrintStream(OutputStream.nullOutputStream()));
        try {
            new HarmonyCapture(args).run();
            System.exit(0);
        } catch (Exception error) {
            System.exit(1);
        }
    }
}
