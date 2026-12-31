const { withAppBuildGradle } = require('expo/config-plugins');
const os = require('node:os');
const path = require('node:path');

// React Native ships no linux-arm64 hermesc (hermes-compiler carries only
// linux64/osx/win64 binaries). The generated app build.gradle pins
// project.react.hermesCommand to the hermes-compiler package with a
// %OS-BIN% placeholder, and the React Native Gradle plugin cannot resolve
// %OS-BIN% on Linux ARM64 ("OS not recognized"). On such hosts, replace
// that line with the repo wrapper that runs the pinned x86-64 hermesc
// under qemu-user. Everywhere else this plugin is a no-op, so ordinary
// development machines keep the template default.
module.exports = function withHermesLinuxArm64(config) {
  if (os.platform() !== 'linux' || os.arch() !== 'arm64') {
    return config;
  }
  return withAppBuildGradle(config, mod => {
    if (mod.modResults.language !== 'groovy') {
      throw new Error('Hermes Linux ARM64 override requires a Groovy app build.gradle');
    }
    const contents = mod.modResults.contents;
    if (contents.includes('hermesc-linux-arm64.sh')) {
      return mod;
    }
    const wrapper = path.join(mod.modRequest.projectRoot, 'scripts', 'hermesc-linux-arm64.sh');
    const replacement = `    hermesCommand = "${wrapper}"`;
    const templateLine = /^[ \t]*hermesCommand\s*=.*%OS-BIN%.*$/m;
    let injected;
    if (templateLine.test(contents)) {
      injected = contents.replace(templateLine, replacement);
    } else if (/^react \{/m.test(contents)) {
      injected = contents.replace(/^react \{/m, `react {\n${replacement}`);
    } else {
      throw new Error('Hermes Linux ARM64 override found neither the template hermesCommand line nor a react block in app build.gradle');
    }
    mod.modResults.contents = injected;
    return mod;
  });
};
