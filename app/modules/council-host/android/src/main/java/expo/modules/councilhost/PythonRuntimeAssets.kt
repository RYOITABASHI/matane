package expo.modules.councilhost

/** Filesystem-independent validation for paths stored in the Python stdlib zip. */
internal object PythonRuntimeAssets {
  fun zipRelativePath(path: String): String {
    require(path.isNotEmpty() && '\u0000' !in path) { "Python asset path is empty or contains a NUL" }
    require(!path.startsWith('/') && !path.startsWith('\\')) { "Python asset path is absolute: $path" }
    require('\\' !in path) { "Python asset path contains a backslash: $path" }
    val segments = path.removeSuffix("/").split('/')
    require(segments.isNotEmpty() && segments.all { it.isNotEmpty() && it != "." && it != ".." }) {
      "Python asset path escapes its runtime: $path"
    }
    return path
  }

  fun linkName(name: String): String {
    require(name.isNotEmpty() && '/' !in name && '\\' !in name && '\u0000' !in name && name != "." && name != "..") {
      "Unsafe Python linker name: $name"
    }
    return name
  }
}
