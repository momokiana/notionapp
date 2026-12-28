const { withMainApplication } = require("expo/config-plugins");

// Configure the signed feed before Expo creates its React host. No relay address
// or credentials in the public APK. Unpaired installs only launch embedded code.
module.exports = (config) => withMainApplication(config, (c) => {
  const app = c.modResults;
  const anchor = "    loadReactNative(this)";
  if (app.language !== "kt" || !app.contents.includes(anchor)) {
    throw new Error("Cannot configure paired updates before React Native starts");
  }
  const init = `    dev.notifier.xiaoaixiaoai.bridge.Prefs(this).otaEndpoint()?.let { endpoint ->
      expo.modules.updates.UpdatesController.overrideConfiguration(this, mapOf("updateUrl" to endpoint))
    }`;
  app.contents = app.contents.replace(/    \/\/ begin paired updates[\s\S]*?    \/\/ end paired updates\n/, "");
  app.contents = app.contents.replace(anchor, `    // begin paired updates
${init}
    // end paired updates
${anchor}`);
  return c;
});
