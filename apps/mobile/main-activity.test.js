import { readFileSync } from "node:fs";
import { expect, test } from "vitest";

const source = readFileSync(
  new URL(
    "./android/app/src/main/java/me/theyashgupta/mediwise/MainActivity.java",
    import.meta.url,
  ),
  "utf8",
);
const beforeCreate = source.slice(0, source.indexOf("super.onCreate("));

test("recreation and history launches discard the old intent before Capacitor starts", () => {
  expect(beforeCreate).toMatch(
    /savedInstanceState != null\s*\|\|.*Intent\.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY.*!= 0/s,
  );
  expect(beforeCreate).toContain("setIntent(new Intent(this, MainActivity.class))");
});

test("launch and subsequent shares expose only external content streams to Capacitor", () => {
  expect(beforeCreate).toContain("filterStreams(getIntent())");
  expect(source).toMatch(
    /onNewIntent\(Intent intent\)\s*\{\s*filterStreams\(intent\);\s*super\.onNewIntent\(intent\)/,
  );
  expect(source).toContain("Intent.ACTION_SEND.equals");
  expect(source).toContain("Intent.ACTION_SEND_MULTIPLE.equals");
  expect(source).toContain('"content".equals(uri.getScheme())');
  expect(source).toContain('!(getPackageName() + ".fileprovider").equalsIgnoreCase(uri.getHost())');
  expect(source).toContain("removeExtra(Intent.EXTRA_STREAM)");
  expect(source).toContain("putParcelableArrayListExtra(Intent.EXTRA_STREAM,");
});

test("Android registers the shared file plugin before Capacitor starts", () => {
  expect(beforeCreate).toContain("registerPlugin(SharedFilePlugin.class)");
  const plugin = readFileSync(
    new URL(
      "./android/app/src/main/java/me/theyashgupta/mediwise/SharedFilePlugin.java",
      import.meta.url,
    ),
    "utf8",
  );
  const bridge = readFileSync(new URL("./src/bridge.ts", import.meta.url), "utf8");
  const name = plugin.match(/@CapacitorPlugin\(name = "([^"]+)"\)/)?.[1];
  expect(name).toBe("SharedFile");
  expect(bridge).toContain(`registerPlugin<SharedFilePlugin>("${name}")`);
  expect(plugin).toMatch(/@PluginMethod\s+public void delete\(PluginCall call\)\s*\{/);
  expect(plugin).toContain('String path = call.getString("path");');
  expect(plugin).toContain('new File(getContext().getCacheDir(), "shared_files")');
  expect(plugin.replace(/\s+/g, " ")).toContain(
    "if (folder.equals(file.getParentFile()) && " +
      "folder.getCanonicalFile().equals(file.getCanonicalFile().getParentFile()) && " +
      "file.isFile()) { file.delete();",
  );
});
