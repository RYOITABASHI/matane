const { withGradleProperties } = require('expo/config-plugins');

// Enable the Gradle build cache in the generated Android project.
//
// The self-hosted CI guest rebuilds this project from a fresh checkout on
// every run, while the Gradle user home persists across runs. Without the
// build cache, every task re-executes from scratch even when its inputs
// are unchanged; with it, unchanged tasks are restored from the local
// build cache under ~/.gradle. This plugin only sets the property in the
// generated android/gradle.properties at prebuild time.
module.exports = function withBuildCache(config) {
  return withGradleProperties(config, mod => {
    const rest = mod.modResults.filter(
      item => !(item.type === 'property' && item.key === 'org.gradle.caching'),
    );
    mod.modResults = [
      ...rest,
      { type: 'property', key: 'org.gradle.caching', value: 'true' },
    ];
    return mod;
  });
};
