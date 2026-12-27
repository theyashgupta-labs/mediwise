package me.theyashgupta.mediwise;

import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import java.io.IOException;

@CapacitorPlugin(name = "SharedFile")
public class SharedFilePlugin extends Plugin {
    @PluginMethod
    public void delete(PluginCall call) {
        String path = call.getString("path");
        try {
            File folder = new File(getContext().getCacheDir(), "shared_files");
            File file = new File(path == null ? "" : path);
            if (folder.equals(file.getParentFile()) &&
                folder.getCanonicalFile().equals(file.getCanonicalFile().getParentFile()) &&
                file.isFile()) {
                file.delete();
            }
        } catch (IOException | SecurityException ignored) {
        }
        call.resolve();
    }
}
