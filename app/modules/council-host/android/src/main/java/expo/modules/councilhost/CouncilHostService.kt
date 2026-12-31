package expo.modules.councilhost

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.os.IBinder
import android.os.Process as AndroidProcess
import android.system.ErrnoException
import android.system.Os
import android.system.OsConstants
import android.util.AtomicFile
import android.util.Log
import java.io.File
import java.io.IOException
import java.util.zip.ZipInputStream
import java.net.HttpURLConnection
import java.net.Proxy
import java.net.InetAddress
import java.net.ServerSocket
import java.net.URL
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import org.json.JSONException
import org.json.JSONObject

class CouncilHostService : Service() {
  private var worker: Thread? = null
  private var executorWorker: Thread? = null
  private var loginWorker: Thread? = null
  private var loginProcess: Process? = null
  private val caBundle by lazy { prepareCaBundle() }
  @Volatile private var facadeRoot: File? = null

  private data class PythonRuntime(val home: File, val bin: File, val linker: File)
  private var pythonRuntime: PythonRuntime? = null

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    if (!CouncilHost.isEnabled(this) || !CouncilHost.isSupported(this)) {
      stopSelf(startId)
      return START_NOT_STICKY
    }

    val channelId = "council-host"
    getSystemService(NotificationManager::class.java).createNotificationChannel(
      NotificationChannel(channelId, "matane の会話サーバー", NotificationManager.IMPORTANCE_LOW)
    )
    val notification = Notification.Builder(this, channelId)
      .setContentTitle("matane")
      .setContentText("端末内で会話の準備をしています")
      .setSmallIcon(android.R.drawable.ic_menu_info_details)
      .setOngoing(true)
    packageManager.getLaunchIntentForPackage(packageName)?.let { launch ->
      notification.setContentIntent(
        PendingIntent.getActivity(this, 0, launch, PendingIntent.FLAG_IMMUTABLE)
      )
    }
    startForeground(8790, notification.build())

    if (worker == null) {
      pythonRuntime = try {
        preparePythonRuntime().also { CouncilHost.pythonStatus = null }
      } catch (error: Exception) {
        markPythonUnavailable(error)
        null
      }
      CouncilHost.rotateSessionToken()
      publish(CouncilHost.Status(state = "starting"))
      val internalExecutorEnabled = CouncilHost.isInternalExecutorEnabled(this)
      worker = Thread({ supervise(internalExecutorEnabled) }, "CouncilHostSupervisor").also { it.start() }
    }
    if (intent?.action == CouncilHost.CODEX_LOGIN_ACTION) startCodexLogin()
    return START_STICKY
  }

  override fun onDestroy() {
    synchronized(this) {
      cancelCodexLogin()
      worker?.interrupt()
      executorWorker?.interrupt()
      worker = null
      executorWorker = null
      CouncilHost.status = CouncilHost.Status()
      CouncilHost.pythonStatus = null
      CouncilHost.internalExecutorStatus = CouncilHost.ExecutorStatus()
    }
    super.onDestroy()
  }

  override fun onTaskRemoved(rootIntent: Intent?) {
    cancelCodexLogin()
    super.onTaskRemoved(rootIntent)
  }

  @Synchronized
  private fun startCodexLogin() {
    if (loginWorker != null || CouncilHost.codexAuthFile(this).isFile) return
    CouncilHost.codexLoginStatus = CouncilHost.CodexLoginStatus("starting")
    loginWorker = Thread(::runCodexLogin, "CouncilCodexLogin").also { it.start() }
  }

  @Synchronized
  private fun cancelCodexLogin() {
    loginWorker?.interrupt()
    loginProcess?.destroyForcibly()
    loginWorker = null
    loginProcess = null
    CouncilHost.codexLoginStatus = CouncilHost.CodexLoginStatus()
  }

  private fun runCodexLogin() {
    val owner = Thread.currentThread()
    var child: Process? = null
    var result = CouncilHost.CodexLoginStatus("failed")
    try {
      for (attempt in 1..300) {
        if (facadeRoot != null) break
        Thread.sleep(100)
      }
      val root = checkNotNull(facadeRoot)
      val home = CouncilHost.cliHome(this)
      check(home.mkdirs() || home.isDirectory)
      val codexHome = File(home, ".codex")
      check(codexHome.mkdirs() || codexHome.isDirectory)
      val binary = File(applicationInfo.nativeLibraryDir, "libcouncil_codex.so")
      val builder = nodeBuilder(root, File(root, "linker"), "codex-login.mjs", home, home)
        .redirectErrorStream(true)
      builder.environment().apply {
        put("COUNCIL_CODEX_COMMAND", binary.absolutePath)
        putAll(cliEnvironment())
        configureCliEnvironment(this, root)
        put("HOME", home.absolutePath)
        remove("COUNCIL_EXECUTOR_TOKEN")
        caBundle?.let { bundle ->
          for (key in listOf("SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS", "CURL_CA_BUNDLE", "REQUESTS_CA_BUNDLE")) {
            put(key, bundle.absolutePath)
          }
          put("SSL_CERT_DIR", checkNotNull(bundle.parent))
        }
      }
      val process = synchronized(this) {
        if (loginWorker !== owner) return
        builder.start().also { loginProcess = it }
      }
      child = process
      process.outputStream.close()
      Thread({
        try {
          readLoginPrompt(process, owner)
        } catch (_: IOException) {
          // The stream closes when the login process is cancelled.
        }
      }, "CouncilCodexLoginOutput").apply { isDaemon = true; start() }

      result = when {
        !process.waitFor(10, TimeUnit.MINUTES) -> CouncilHost.CodexLoginStatus("timed_out")
        process.exitValue() == 0 && CouncilHost.codexAuthFile(this).isFile ->
          CouncilHost.CodexLoginStatus("signed_in")
        else -> CouncilHost.CodexLoginStatus("failed")
      }
    } catch (_: InterruptedException) {
      owner.interrupt()
    } catch (_: Exception) {
      // The CLI output is deliberately kept out of application logs.
    } finally {
      child?.destroyForcibly()
      synchronized(this) {
        if (loginWorker === owner) {
          loginWorker = null
          loginProcess = null
          CouncilHost.codexLoginStatus = result
        }
      }
    }
  }

  private fun readLoginPrompt(process: Process, owner: Thread) {
    val verificationUrl = "https://auth.openai.com/codex/device"
    val ansi = Regex("\\u001B\\[[0-?]*[ -/]*[@-~]")
    val userCode = Regex("[A-Z0-9]{3,8}(?:-[A-Z0-9]{3,8})+")
    var sawUrl = false
    var sawCodePrompt = false
    process.inputStream.bufferedReader().useLines { lines ->
      for (raw in lines) {
        val line = raw.replace(ansi, "").trim()
        if (line == verificationUrl) sawUrl = true
        if (sawUrl && line.contains("Enter this one-time code", ignoreCase = true)) sawCodePrompt = true
        if (sawCodePrompt && userCode.matches(line)) {
          synchronized(this) {
            if (loginWorker === owner) {
              CouncilHost.codexLoginStatus = CouncilHost.CodexLoginStatus("awaiting_browser", verificationUrl, line)
            }
          }
          sawCodePrompt = false
        }
      }
    }
  }

  private fun cliEnvironment(): Map<String, String> = buildMap {
    put("COUNCIL_CLI_HOME", CouncilHost.cliHome(this@CouncilHostService).absolutePath)
    put("COUNCIL_NATIVE_LIB_DIR", applicationInfo.nativeLibraryDir)
    val runtime = pythonRuntime
    if (runtime == null) {
      put("COUNCIL_PYTHON_STATUS", CouncilHost.pythonStatus ?: "python unavailable")
    } else {
      put("COUNCIL_PYTHON_STATUS", "available")
      put("COUNCIL_PYTHON_BIN_DIR", runtime.bin.absolutePath)
      put("COUNCIL_PYTHON_LD_LIBRARY_PATH", runtime.linker.absolutePath)
      put("PYTHONHOME", runtime.home.absolutePath)
      put("PYTHONDONTWRITEBYTECODE", "1")
      put("PYTHONIOENCODING", "utf-8")
    }
    caBundle?.let { put("COUNCIL_CA_BUNDLE", it.absolutePath) }
  }

  private fun preparePythonRuntime(): PythonRuntime {
    val version = assets.open("$PYTHON_ASSETS/version.txt").bufferedReader().use { it.readText().trim() }
    val home = File(filesDir, "council-python")
    val backup = File(filesDir, "council-python-previous")
    recoverPythonRuntime(home, backup)
    val marker = File(home, "version.txt")
    if (!marker.isFile || marker.readText().trim() != version) {
      val staging = File(filesDir, "council-python-staging")
      check(!staging.exists() || staging.deleteRecursively()) { "Unable to clear Python staging directory" }
      try {
        ensureDirectory(staging, "Python staging directory")
        assets.open("$PYTHON_ASSETS/stdlib.zip").use { input ->
          ZipInputStream(input).use { zip ->
            while (true) {
              val entry = zip.nextEntry ?: break
              val relative = PythonRuntimeAssets.zipRelativePath(entry.name)
              val output = File(staging, relative)
              if (entry.isDirectory) {
                ensureDirectory(output, "Python asset directory")
              } else {
                ensureDirectory(checkNotNull(output.parentFile), "Python asset parent directory")
                output.outputStream().use { zip.copyTo(it) }
              }
              zip.closeEntry()
            }
          }
        }
        File(staging, "version.txt").writeText(version)
        installPythonRuntime(staging, home, backup)
      } catch (error: Exception) {
        if (staging.exists() && !staging.deleteRecursively()) {
          Log.w(TAG, "Unable to remove failed Python staging directory")
        }
        throw error
      }
    }
    val bin = File(filesDir, "council-bin")
    ensureDirectory(bin, "Python command directory")
    val interpreter = File(applicationInfo.nativeLibraryDir, "libcouncil_py_python3.so")
    check(interpreter.isFile) { "Missing bundled Python interpreter" }
    for (name in listOf("python3", "python")) {
      val link = File(bin, name)
      replaceSymlink(link, interpreter)
    }
    // Codex runs shell commands through bash; the APK carries Termux's bash, which needs the
    // bundled linker directory (handed to Codex commands via shell_environment_policy).
    val bash = File(applicationInfo.nativeLibraryDir, "libcouncil_py_bash.so")
    check(bash.isFile) { "Missing bundled bash" }
    replaceSymlink(File(bin, "bash"), bash)
    return PythonRuntime(home, bin, File(filesDir, "council-python-linker"))
  }

  private fun recoverPythonRuntime(home: File, backup: File) {
    if (!home.exists() && backup.exists()) {
      check(backup.renameTo(home)) { "Unable to restore the previous Python runtime" }
    } else if (home.exists() && backup.exists()) {
      if (!backup.deleteRecursively()) Log.w(TAG, "Unable to remove the previous Python runtime backup")
    }
  }

  private fun installPythonRuntime(staging: File, home: File, backup: File) {
    check(!backup.exists() || backup.deleteRecursively()) { "Unable to clear the previous Python runtime backup" }
    var movedCurrentRuntime = false
    try {
      if (home.exists()) {
        check(home.renameTo(backup)) { "Unable to stage the current Python runtime for replacement" }
        movedCurrentRuntime = true
      }
      check(staging.renameTo(home)) { "Unable to install Python runtime" }
      if (backup.exists() && !backup.deleteRecursively()) {
        Log.w(TAG, "Unable to remove the previous Python runtime")
      }
    } catch (error: Exception) {
      if (movedCurrentRuntime && !home.exists() && backup.exists() && !backup.renameTo(home)) {
        Log.e(TAG, "Unable to restore the previous Python runtime")
      }
      throw error
    }
  }

  private fun ensureDirectory(directory: File, description: String) {
    check(directory.mkdirs() || directory.isDirectory) { "Unable to create $description: ${directory.absolutePath}" }
  }

  private fun replaceSymlink(link: File, target: File) {
    val currentTarget = runCatching { Os.readlink(link.absolutePath) }.getOrNull()
    if (currentTarget == target.absolutePath) return
    val exists = try {
      Os.lstat(link.absolutePath)
      true
    } catch (error: ErrnoException) {
      if (error.errno == OsConstants.ENOENT) false else throw error
    }
    if (exists) {
      check(link.delete()) { "Unable to replace link: ${link.absolutePath}" }
    }
    Os.symlink(target.absolutePath, link.absolutePath)
  }

  private fun markPythonUnavailable(error: Exception) {
    pythonRuntime = null
    val detail = error.message?.replace(Regex("\\s+"), " ")?.trim()?.take(240)
      ?.takeIf { it.isNotEmpty() } ?: error.javaClass.simpleName
    CouncilHost.pythonStatus = "python unavailable: $detail"
    Log.w(TAG, CouncilHost.pythonStatus, error)
  }

  private fun prepareCaBundle(): File? {
    val directory = File(filesDir, "council-ca")
    val bundle = File(directory, "ca-certificates.crt")
    val atomic = AtomicFile(bundle)
    return try {
      val certificates = File("/apex/com.android.conscrypt/cacerts")
        .listFiles { file -> file.isFile && file.name.matches(Regex("[0-9a-fA-F]{8}\\.[0-9]+")) }
        .orEmpty().sortedBy { it.name }
      check(certificates.isNotEmpty())
      check(directory.mkdirs() || directory.isDirectory)
      val output = atomic.startWrite()
      try {
        for (certificate in certificates) {
          certificate.inputStream().use { it.copyTo(output) }
          output.write('\n'.code)
        }
        atomic.finishWrite(output)
      } catch (error: Exception) {
        atomic.failWrite(output)
        throw error
      }
      bundle.takeIf { it.isFile }
    } catch (_: Exception) {
      atomic.delete()
      Log.w(TAG, "Unable to prepare the Conscrypt CA bundle")
      null
    }
  }

  private fun publish(status: CouncilHost.Status) = synchronized(this) {
    // A finishing worker must never overwrite the stopped status.
    if (!Thread.currentThread().isInterrupted) CouncilHost.status = status
  }

  private fun supervise(internalExecutorEnabled: Boolean) {
    var status = CouncilHost.Status(state = "starting")
    try {
      caBundle
      importCouncilStore()
      while (!Thread.currentThread().isInterrupted) {
        var child: Process? = null
        var ready: File? = null
        try {
          val root = deployFacade()
          CouncilHost.port = choosePort()
          val linkerDir = File(root, "linker")
          val internalToken = if (internalExecutorEnabled) CouncilHost.internalExecutorToken(this) else null
          if (internalToken != null && executorWorker == null) {
            CouncilHost.executorPort = choosePort()
            prepareLinker(linkerDir)
            startExecutorSupervisor(root, linkerDir, internalToken)
          }
          val readyFile = File.createTempFile("council-ready-", ".pid", cacheDir)
          ready = readyFile
          if (internalToken == null) prepareLinker(linkerDir)
          facadeRoot = root
          val process = launchFacade(root, linkerDir, readyFile, internalToken)
          child = process
          drainOutput(process)
          var failures = 0
          while (process.isAlive) {
            val pid = readyFile.readText().toIntOrNull()
            if (pid != null && heartbeat()) {
              failures = 0
              status = status.copy(state = "running", pid = pid, lastHeartbeat = System.currentTimeMillis())
              publish(status)
            } else if (++failures >= 5) {
              Log.w(TAG, "Node heartbeat timed out")
              break
            } else {
              status = status.copy(state = "starting", pid = pid)
              publish(status)
            }
            if (process.waitFor(if (pid == null) 3L else 5L, TimeUnit.SECONDS)) break
          }
          if (!process.isAlive) Log.w(TAG, "Node exited with code ${process.exitValue()}")
        } catch (error: InterruptedException) {
          throw error
        } catch (error: Exception) {
          Log.w(TAG, "Unable to run the Council host", error)
        } finally {
          child?.destroyForcibly()
          ready?.delete()
        }

        status = status.copy(state = "restarting", pid = null, restartCount = status.restartCount + 1)
        publish(status)
        Thread.sleep(5000)
      }
    } catch (_: InterruptedException) {
      Thread.currentThread().interrupt()
    }
  }

  private fun importCouncilStore() {
    val result = mutableListOf("timestamp=${System.currentTimeMillis()}")
    var external: File? = null
    lateinit var home: File
    var temporary: File? = null
    var backup: File? = null
    var installed = false
    try {
      result += "stage=resolve external files directory"
      external = getExternalFilesDir(null)
      result += "externalDir=${external?.absolutePath ?: "unavailable"}"
      val primary = external?.let { File(it, "council-migration") }
      val stagingExists = primary?.exists()
      result += "staging.exists()=${stagingExists ?: "unavailable"}"
      val manifestExists = primary?.let { File(it, "manifest.json").exists() }
      result += "manifest.exists()=${manifestExists ?: "unavailable"}"

      val staging = if (primary != null && stagingExists == true) {
        if (manifestExists != true) {
          result += "outcome=no-op (primary staging manifest missing)"
          return
        }
        primary
      } else {
        val fallback = File("/storage/emulated/0/Android/data/$packageName/files/council-migration")
        result += "stage=probe fallback"
        result += "fallbackPath=${fallback.absolutePath}"
        result += "fallback.staging.exists()=${fallback.exists()}"
        val fallbackManifestExists = File(fallback, "manifest.json").exists()
        result += "fallback.manifest.exists()=$fallbackManifestExists"
        if (!fallbackManifestExists) {
          result += "outcome=no-op (fallback staging manifest missing)"
          return
        }
        fallback
      }
      result += "matchedPath=${staging.absolutePath}"

      result += "stage=create temporary store"
      home = File(filesDir, "council-home")
      val importDir = File(filesDir, "council-home-import-${UUID.randomUUID()}")
      check(importDir.mkdir()) { "Unable to create the temporary Council store" }
      temporary = importDir
      result += "stage=copy staging"
      Log.i(TAG, "Copying staged Council store to ${importDir.name}")
      check(staging.copyRecursively(importDir, overwrite = true)) { "Unable to copy the staged Council store" }

      val xattrManifest = File(importDir, "council-xattrs.json")
      if (xattrManifest.exists()) {
        result += "stage=apply xattrs"
        val manifest = JSONObject(xattrManifest.readText())
        require(manifest.get("version") == 1) { "Unsupported Council xattr manifest version" }
        val entries = manifest.getJSONArray("entries")
        val importRoot = importDir.canonicalFile.toPath()
        for (index in 0 until entries.length()) {
          val entry = entries.getJSONObject(index)
          val path = entry.get("path")
          require(path is String && path.isNotEmpty() && '\u0000' !in path &&
            !File(path).isAbsolute && ".." !in path.split('/')) { "Invalid xattr path at entry $index" }
          val target = File(importDir, path).canonicalFile
          require(target.toPath().startsWith(importRoot)) { "Invalid xattr path at entry $index" }
          val name = entry.get("name")
          require(name is String && name == "user.council_store_identity") { "Invalid xattr name at entry $index" }
          val value = entry.get("value")
          require(value is String) { "Invalid xattr value at entry $index" }
          Os.setxattr(target.path, name, value.toByteArray(Charsets.UTF_8), 0)
        }
        check(xattrManifest.delete()) { "Unable to remove the Council xattr manifest" }
        result += "xattrs=${entries.length()}"
      } else {
        result += "xattrs=absent"
      }

      result += "stage=inspect current store"
      if (home.exists()) {
        val entries = checkNotNull(home.list()) { "Unable to list the current Council store" }
        if (entries.isNotEmpty()) {
          result += "stage=prune older backups"
          val backups = checkNotNull(filesDir.listFiles { file ->
            file.name.startsWith("council-home-backup-")
          }) { "Unable to list Council store backups" }
          for (older in backups) {
            Log.i(TAG, "Removing older Council store backup ${older.name}")
            check(older.deleteRecursively()) { "Unable to remove Council store backup ${older.name}" }
          }
          result += "stage=back up current store"
          val destination = File(filesDir, "council-home-backup-${System.currentTimeMillis()}")
          Log.i(TAG, "Moving current Council store to ${destination.name}")
          check(home.renameTo(destination)) { "Unable to back up the current Council store" }
          backup = destination
        }
      }

      result += "stage=install staged store"
      Log.i(TAG, "Installing staged Council store")
      check(importDir.renameTo(home)) { "Unable to install the staged Council store" }
      installed = true
      result += "stage=remove staging"
      Log.i(TAG, "Removing consumed Council migration staging directory")
      check(staging.deleteRecursively()) { "Unable to remove the consumed Council migration staging directory" }
      Log.i(TAG, "Council store migration complete")
      result += "outcome=success"
      result += "backup=${backup?.name ?: "none"}"
    } catch (error: Exception) {
      result += "outcome=failure"
      result += "exception=${error.javaClass.name}: ${error.message}"
      Log.w(TAG, "Council store migration failed", error)
      if (!installed) {
        backup?.let { previous ->
          result += "stage=restore previous store"
          if (previous.renameTo(home)) {
            result += "restore=success"
            Log.i(TAG, "Restored the previous Council store")
          } else {
            result += "restore=failure"
            Log.e(TAG, "Unable to restore the previous Council store from ${previous.name}")
          }
        }
        temporary?.let { directory ->
          result += "stage=remove temporary store"
          if (!directory.deleteRecursively()) {
            Log.w(TAG, "Unable to remove temporary Council store ${directory.name}")
          }
        }
      }
    } finally {
      runCatching {
        external?.let {
          File(it, "council-migration-result.txt").writeText(result.joinToString("\n", postfix = "\n"))
        }
      }
    }
  }

  private fun startExecutorSupervisor(root: File, linkerDir: File, token: String) {
    val firstLaunch = CountDownLatch(1)
    synchronized(this) {
      if (Thread.currentThread().isInterrupted) throw InterruptedException()
      executorWorker = Thread({
        superviseExecutor(root, linkerDir, token, firstLaunch)
      }, "CouncilExecutorSupervisor").also { it.start() }
    }
    firstLaunch.await()
  }

  private fun superviseExecutor(root: File, linkerDir: File, token: String, firstLaunch: CountDownLatch) {
    var status = CouncilHost.ExecutorStatus()
    try {
      while (!Thread.currentThread().isInterrupted) {
        var child: Process? = null
        try {
          val process = launchExecutor(root, linkerDir, token)
          child = process
          firstLaunch.countDown()
          drainOutput(process)
          var failures = 0
          while (process.isAlive && !Thread.currentThread().isInterrupted) {
            val healthy = heartbeat(CouncilHost.executorPort, token)
            failures = if (healthy) 0 else failures + 1
            status = status.copy(running = healthy)
            publishExecutor(status)
            if (failures >= 5) {
              Log.w(TAG, "Executor heartbeat timed out")
              break
            }
            if (process.waitFor(if (healthy) 5L else 3L, TimeUnit.SECONDS)) break
          }
          if (!process.isAlive) Log.w(TAG, "Executor exited with code ${process.exitValue()}")
        } catch (error: InterruptedException) {
          throw error
        } catch (error: Exception) {
          Log.w(TAG, "Unable to run the Council executor", error)
        } finally {
          child?.destroyForcibly()
        }
        status = CouncilHost.ExecutorStatus(restartCount = status.restartCount + 1)
        publishExecutor(status)
        Thread.sleep(5000)
      }
    } catch (_: InterruptedException) {
      Thread.currentThread().interrupt()
    }
  }

  private fun publishExecutor(status: CouncilHost.ExecutorStatus) = synchronized(this) {
    if (!Thread.currentThread().isInterrupted) CouncilHost.internalExecutorStatus = status
  }

  private fun prepareLinker(linkerDir: File) {
    val nativeDir = File(applicationInfo.nativeLibraryDir)
    ensureDirectory(linkerDir, "Node linker directory")
    for (soname in SONAMES) {
      val library = File(nativeDir, "libcouncil_${soname.removePrefix("lib")}.so")
      check(library.isFile) { "Missing bundled Node library: $soname" }
      val link = File(linkerDir, soname)
      replaceSymlink(link, library)
    }
    val runtime = pythonRuntime ?: return
    try {
      preparePythonLinker(runtime, nativeDir)
    } catch (error: Exception) {
      // Python only powers distillation. Do not keep the facade from serving chat and CLI auth.
      markPythonUnavailable(error)
    }
  }

  private fun preparePythonLinker(runtime: PythonRuntime, nativeDir: File) {
    val pythonLinkerDir = runtime.linker
    ensureDirectory(pythonLinkerDir, "Python linker directory")
    val pythonSonames = assets.open("$PYTHON_ASSETS/runtime-libs.txt").bufferedReader().useLines { lines ->
      lines.filter { it.isNotBlank() }.map(PythonRuntimeAssets::linkName).toList()
    }
    for (soname in pythonSonames) {
      val library = File(nativeDir, "libcouncil_py_${soname.removePrefix("lib")}.so")
      check(library.isFile) { "Missing bundled Python library: $soname" }
      replaceSymlink(File(pythonLinkerDir, soname), library)
    }
    val dynload = File(runtime.home, "lib/python$PYTHON_VERSION/lib-dynload")
    ensureDirectory(dynload, "Python extension directory")
    assets.open("$PYTHON_ASSETS/dynload.txt").bufferedReader().useLines { modules ->
      for (module in modules.filter { it.isNotBlank() }.map(PythonRuntimeAssets::linkName)) {
        val library = File(nativeDir, "libcouncil_py_dynload_$module")
        check(library.isFile) { "Missing bundled Python extension: $module" }
        replaceSymlink(File(dynload, module), library)
      }
    }
  }

  private fun launchExecutor(root: File, linkerDir: File, token: String): Process {
    val home = File(filesDir, "council-executor-home").apply { mkdirs() }
    val envHome = File(noBackupFilesDir, "council-home-env")
    check(envHome.mkdirs() || envHome.isDirectory) { "Unable to create the executor HOME" }
    val cliHome = CouncilHost.cliHome(this)
    check(cliHome.mkdirs() || cliHome.isDirectory) { "Unable to create the CLI HOME" }
    val builder = nodeBuilder(root, linkerDir, "start-executor.mjs", home, envHome)
    builder.environment().apply {
      put("COUNCIL_HOME", home.absolutePath)
      put("COUNCIL_EXECUTOR_TOKEN", token)
      putAll(cliEnvironment())
      configureCliEnvironment(this, root)
      put("COUNCIL_EXECUTOR_PORT", CouncilHost.executorPort.toString())
      put("COUNCIL_EXECUTOR_PAIRING_ARM", "0")
    }
    return builder.start()
  }

  private fun configureCliEnvironment(env: MutableMap<String, String>, root: File) {
    // Stage 2 may already have supplied the shared CLI HOME and CA bundle.
    val cliHome = env["COUNCIL_CLI_HOME"] ?: CouncilHost.cliHome(this).absolutePath
    val directory = File(cliHome)
    check(directory.mkdirs() || directory.isDirectory) { "Unable to create CLI HOME" }
    env["COUNCIL_CLI_HOME"] = cliHome
    env["COUNCIL_NATIVE_LIB_DIR"] = applicationInfo.nativeLibraryDir
    if (env["COUNCIL_CA_BUNDLE"] == null) {
      val bundle = File(filesDir, "council-ca/ca-certificates.crt")
      if (bundle.isFile) env["COUNCIL_CA_BUNDLE"] = bundle.absolutePath
    }
    env["COUNCIL_CODEX_PROXY_SCRIPT"] = File(root, "cli-proxy.mjs").absolutePath
  }

  private fun launchFacade(root: File, linkerDir: File, ready: File, internalToken: String?): Process {
    val home = File(filesDir, "council-home").apply { mkdirs() }
    val builder = nodeBuilder(root, linkerDir, "start.mjs", home, home)
    builder.environment().apply {
      put("COUNCIL_HOME", home.absolutePath)
      put("COUNCIL_PRINCIPAL", "host:operator")
      put("COUNCIL_HUMAN_PRINCIPALS", "host:operator")
      put("COUNCIL_HTTP_HOST", CouncilHost.HOST)
      put("COUNCIL_HTTP_PORT", CouncilHost.port.toString())
      put("COUNCIL_HTTP_TOKEN", CouncilHost.token(this@CouncilHostService))
      // The public app ships Codex as its only agent; chats recorded with a Claude seat run on Codex.
      put("COUNCIL_CODEX_ONLY", "1")
      // The registry's default sits beside the bundled personas inside council-facade, which
      // deployFacade replaces on every facade update; keep the user's personas in council-home.
      put("OSHI_LOCAL_PERSONAS_PATH", File(home, "local-personas.json").absolutePath)
      putAll(cliEnvironment())
      configureCliEnvironment(this, root)
      (internalToken ?: CouncilHost.executorToken(this@CouncilHostService))?.let { token ->
        put("COUNCIL_EXECUTOR_URL", CouncilHost.executorUrl())
        put("COUNCIL_EXECUTOR_TOKEN", token)
        put("COUNCIL_EXECUTOR_KINDS", "codex")
      }
      put("COUNCIL_READY_FILE", ready.absolutePath)
    }
    return builder.start()
  }

  private fun nodeBuilder(root: File, linkerDir: File, entry: String, cwd: File, envHome: File): ProcessBuilder {
    val builder = ProcessBuilder(
      File(applicationInfo.nativeLibraryDir, "libcouncil_node.so").absolutePath,
      File(root, entry).absolutePath
    ).directory(cwd).redirectErrorStream(true)
    builder.environment().apply {
      put("COUNCIL_SUPERVISOR_PID", AndroidProcess.myPid().toString())
      put("LD_LIBRARY_PATH", linkerDir.absolutePath)
      put("HOME", envHome.absolutePath)
      put("TMPDIR", cacheDir.absolutePath)
      put("PATH", "/system/bin")
    }
    return builder
  }

  private fun drainOutput(process: Process) {
    // Drain the child's output without retaining an ever-growing log file.
    process.outputStream.close()
    Thread({
      try {
        process.inputStream.bufferedReader().useLines { lines ->
          lines.forEach { line -> Log.i(TAG, line) }
        }
      } catch (_: IOException) {
        // The process was closed during shutdown.
      }
    }, "CouncilNodeOutput").start()
  }

  private fun heartbeat(port: Int = CouncilHost.port, token: String? = null): Boolean {
    if (port <= 0) return false
    val connection = URL("http://${CouncilHost.HOST}:$port/health")
      .openConnection(Proxy.NO_PROXY) as HttpURLConnection
    return try {
      connection.connectTimeout = 1500
      connection.readTimeout = 1500
      connection.instanceFollowRedirects = false
      if (token != null) connection.setRequestProperty("Authorization", "Bearer $token")
      connection.responseCode == 200 && (token == null || connection.inputStream.bufferedReader().use {
        JSONObject(it.readText()).opt("internal") == true
      })
    } catch (_: JSONException) {
      false
    } catch (_: IOException) {
      false
    } finally {
      connection.disconnect()
    }
  }

  private fun choosePort(): Int {
    ServerSocket(0, 1, InetAddress.getByName(CouncilHost.HOST)).use { return it.localPort }
  }

  private fun deployFacade(): File {
    val version = assets.open("$ASSETS/version.txt").bufferedReader().use { it.readText().trim() }
    val root = File(filesDir, "council-facade")
    val marker = File(root, "version.txt")
    if (marker.isFile && marker.readText().trim() == version) return root

    val staging = File(filesDir, "council-facade-staging")
    staging.deleteRecursively()
    copyAssets(ASSETS, staging)
    check(root.deleteRecursively() && staging.renameTo(root)) { "Unable to deploy the Council facade" }
    return root
  }

  private fun copyAssets(path: String, output: File) {
    val entries = checkNotNull(assets.list(path))
    if (entries.isNotEmpty()) {
      output.mkdirs()
      for (entry in entries) copyAssets("$path/$entry", File(output, entry))
    } else {
      assets.open(path).use { input ->
        output.outputStream().use { input.copyTo(it) }
      }
    }
  }

  private companion object {
    const val TAG = "CouncilHost"
    const val ASSETS = "council-facade"
    const val PYTHON_ASSETS = "council-python"
    const val PYTHON_VERSION = "3.14"
    val SONAMES = listOf(
      "libz.so.1", "libcares.so", "libsqlite3.so", "libcrypto.so.3", "libssl.so.3",
      "libicui18n.so.79", "libicuuc.so.79", "libicudata.so.79", "libc++_shared.so"
    )
  }
}
