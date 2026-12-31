package expo.modules.councilhost

import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test

class PythonRuntimeAssetsTest {
  @Test fun `accepts normal zip paths`() {
    assertEquals("lib/python3.14/pathlib.py", PythonRuntimeAssets.zipRelativePath("lib/python3.14/pathlib.py"))
    assertEquals("lib/python3.14/", PythonRuntimeAssets.zipRelativePath("lib/python3.14/"))
  }

  @Test fun `rejects zip traversal and absolute paths`() {
    for (path in listOf("", "/etc/passwd", "../escape", "lib/../escape", "lib\\escape", "./escape")) {
      assertThrows(IllegalArgumentException::class.java) { PythonRuntimeAssets.zipRelativePath(path) }
    }
  }

  @Test fun `accepts only base names for links`() {
    assertEquals("libpython3.14.so.1.0", PythonRuntimeAssets.linkName("libpython3.14.so.1.0"))
    for (name in listOf("", "../lib.so", "dir/lib.so", "dir\\lib.so")) {
      assertThrows(IllegalArgumentException::class.java) { PythonRuntimeAssets.linkName(name) }
    }
  }
}
