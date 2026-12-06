package expo.modules.mixtapewakelock

import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.media.AudioRecordingConfiguration
import android.media.AudioFormat
import android.media.MediaCodec
import android.media.MediaExtractor
import android.media.MediaFormat
import android.media.MediaRecorder
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.os.Looper
import android.os.SystemClock
import android.os.PowerManager
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class MixtapeWakelockModule : Module() {
  private var wakeLock: PowerManager.WakeLock? = null
  private var recordingCallback: AudioManager.AudioRecordingCallback? = null
  private var lastSilenced = false
  // Session ids already capturing when the watch started, i.e. not ours. See
  // mineOnly: the callback is handed every app's recording, so without this
  // another app's silencing is reported as ours.
  private var baselineSessions: Set<Int> = emptySet()
  // Own thread, so the segment tick does not sit behind whatever else is
  // queued on the main looper.
  private var segThread: HandlerThread? = null
  private var segHandler: Handler? = null
  private var segRunnable: Runnable? = null
  private var segSeq = 0
  // The activity strip's sampling clock; see startMeterTick.
  private var meterRunnable: Runnable? = null
  // Set when the notification's Stop opened the app; read once by JS, which
  // may not be listening yet when the activity is recreated.
  private var stopRequested = false

  override fun definition() = ModuleDefinition {
    Name("MixtapeWakelock")

    Events("onRecordingSilenced", "onSegmentDue", "onStopRequested", "onMeterTick")

    // Must be called with the app on screen: that is the only moment Android
    // lets a microphone foreground service start. Resolves false when it was
    // refused, so the caller can fall back to expo-audio's own service.
    AsyncFunction("startTakeService") { text: String, promise: Promise ->
      val context = appContext.reactContext
      if (context == null) {
        promise.resolve(false)
      } else if (MixtapeRecordingService.running) {
        // Still held by the last take's save: this take gets its own id, so
        // a Stop meant for the last one does not end it.
        MixtapeRecordingService.takeId = System.currentTimeMillis()
        updateNotification(context, text)
        promise.resolve(true)
      } else {
        MixtapeRecordingService.onStarted = { ok -> promise.resolve(ok) }
        try {
          // startService, not startForegroundService: the app is in the
          // foreground, and this way a refused startForeground() just stops
          // the service instead of tripping the five-second crash contract.
          context.startService(
            Intent(context, MixtapeRecordingService::class.java)
              .putExtra(MixtapeRecordingService.EXTRA_TEXT, text)
          )
        } catch (e: Exception) {
          MixtapeRecordingService.onStarted = null
          promise.resolve(false)
        }
      }
    }

    Function("updateTakeService") { text: String ->
      val context = appContext.reactContext
      if (context != null && MixtapeRecordingService.running) updateNotification(context, text)
      null
    }

    Function("stopTakeService") {
      val context = appContext.reactContext
      if (context != null) {
        context.stopService(Intent(context, MixtapeRecordingService::class.java))
      }
      null
    }

    Function("isTakeServiceRunning") {
      MixtapeRecordingService.running
    }

    // expo-audio's recorder calls need an activity. After a swipe from recents
    // the JS runtime and the recorder survive without one, and a stop then
    // throws halfway, so the caller waits for the app to be reopened instead.
    Function("hasActivity") {
      appContext.currentActivity != null
    }

    // Milliseconds since boot, sleep included. Durations and the take's cap
    // are measured on this, so a wall-clock correction cannot move them.
    Function("elapsedRealtime") {
      SystemClock.elapsedRealtime().toDouble()
    }

    Function("consumeStopRequest") {
      val was = stopRequested
      stopRequested = false
      was
    }

    OnNewIntent { intent -> checkStopIntent(intent) }

    OnActivityEntersForeground {
      appContext.currentActivity?.intent?.let { checkStopIntent(it) }
    }

    // Hold a partial wakelock so the CPU keeps running (screen can be off) and
    // the audio recording thread isn't starved during Doze.
    Function("acquire") {
      val context = appContext.reactContext
      if (context != null) {
        val pm = context.getSystemService(Context.POWER_SERVICE) as PowerManager
        if (wakeLock == null) {
          wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "Mixtape:recording")
          wakeLock?.setReferenceCounted(false)
        }
        if (wakeLock?.isHeld != true) {
          // A leak cap, not a take limit: release() ends it at endTake. It
          // was 4h while the record screen offers 5h and 10h takes, and when
          // the app's own service is refused this is the only lock holding
          // the CPU — past 4h a screen-off segmented take slept, the segment
          // tick (a Handler on uptime, which stops in deep sleep) never fired,
          // and the rest of the take went unrecorded. 12h matches the
          // service's own lock in MixtapeRecordingService.
          wakeLock?.acquire(12 * 60 * 60 * 1000L)
        }
      }
    }

    Function("release") {
      if (wakeLock?.isHeld == true) {
        wakeLock?.release()
      }
    }

    // Every audio input the system can see, unfiltered. expo-audio's own
    // getAvailableInputs() keeps only the built-in mic, a wired headset and
    // Bluetooth SCO, so a USB-C mic dongle is invisible through it. This is
    // the same AudioManager query a plain Android recorder app makes, and it
    // needs no recorder instance, so it works before a take starts.
    Function("listInputs") {
      val context = appContext.reactContext
        ?: return@Function emptyList<Map<String, Any>>()
      val am = context.getSystemService(Context.AUDIO_SERVICE) as AudioManager
      am.getDevices(AudioManager.GET_DEVICES_INPUTS).map { device ->
        mapOf(
          // id is what expo-audio's setInput() resolves against.
          "id" to device.id,
          "name" to device.productName.toString(),
          "type" to typeName(device.type),
          "external" to EXTERNAL_TYPES.contains(device.type),
          // How many channels the hardware can actually deliver. A dongle
          // reporting 2 is the prerequisite for per-mic separation.
          "channels" to device.channelCounts.toList()
        )
      }
    }

    // A Bluetooth mic only carries sound once something asks for it as the
    // call device: until then the earbuds stay in music mode and a recording
    // gets the phone's own mic. setCommunicationDevice takes the OUTPUT side
    // of the headset (it rejects an input), so the input picked in the app is
    // matched to its output by type and address. Whether ordinary MIC
    // recording then follows the headset is up to the phone's audio policy,
    // so this only says the route was requested; what the take is really on
    // is read back with recordingInput and shown.
    Function("startCallMic") { inputId: Int ->
      val context = appContext.reactContext
      var ok = false
      if (context != null) {
        val am = context.getSystemService(Context.AUDIO_SERVICE) as AudioManager
        val input = am.getDevices(AudioManager.GET_DEVICES_INPUTS).firstOrNull { it.id == inputId }
        if (input != null) {
          if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            val sinks = am.availableCommunicationDevices
            val want = input.type
            val sink = sinks.firstOrNull { it.type == want && it.address == input.address }
              ?: sinks.firstOrNull { it.type == want && it.productName == input.productName }
              ?: sinks.firstOrNull { it.type == want }
            ok = try { sink != null && am.setCommunicationDevice(sink) } catch (e: Exception) { false }
          } else if (input.type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO) {
            ok = try { am.startBluetoothSco(); am.isBluetoothScoOn = true; true } catch (e: Exception) { false }
          }
        }
      }
      ok
    }

    // Hands the headset back to music mode. Without it the earbuds stay in
    // call quality after the take, for every app.
    Function("stopCallMic") {
      val context = appContext.reactContext
      if (context != null) {
        val am = context.getSystemService(Context.AUDIO_SERVICE) as AudioManager
        try {
          if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) am.clearCommunicationDevice()
          else { am.isBluetoothScoOn = false; am.stopBluetoothSco() }
        } catch (e: Exception) {}
      }
      null
    }

    // The input this app's take is actually recording from, as Android
    // routed it, or null when it cannot tell (no take, Android below 10, or
    // the device is not reported). This is the truth the Record screen shows:
    // a chosen mic that dropped out is replaced by the phone mic silently.
    Function("recordingInput") {
      val context = appContext.reactContext
      var out: Map<String, Any>? = null
      if (context != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        val am = context.getSystemService(Context.AUDIO_SERVICE) as AudioManager
        val dev = try { mineOnly(am.activeRecordingConfigurations).lastOrNull()?.audioDevice } catch (e: Exception) { null }
        if (dev != null) {
          out = mapOf("id" to dev.id, "name" to dev.productName.toString(), "type" to typeName(dev.type))
        }
      }
      out
    }

    // Android hands an ordinary app SILENCE, not an error, when something with
    // a higher-priority use case holds the mic — a VoIP call is the case that
    // matters here. The take then runs to completion and the file is a
    // well-formed, entirely empty recording. isClientSilenced() is the only
    // way to know it happened, so watch it and let the screen say so while
    // there is still time to do something about it.
    // Guarded with a single condition rather than early returns: this builder
    // types its body as Any?, and a bare return@Function is Unit.
    Function("startSilenceWatch") {
      val context = appContext.reactContext
      if (
        context != null &&
        Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q &&
        recordingCallback == null
      ) {
        val am = context.getSystemService(Context.AUDIO_SERVICE) as AudioManager
        lastSilenced = false
        baselineSessions = try {
          am.activeRecordingConfigurations.map { it.clientAudioSessionId }.toSet()
        } catch (e: Exception) {
          emptySet()
        }
        val cb = object : AudioManager.AudioRecordingCallback() {
          override fun onRecordingConfigChanged(
            configs: MutableList<AudioRecordingConfiguration>?
          ) {
            val silenced =
              if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q)
                mineOnly(configs).any { it.isClientSilenced }
              else false
            if (silenced != lastSilenced) {
              lastSilenced = silenced
              this@MixtapeWakelockModule.sendEvent(
                "onRecordingSilenced",
                mapOf("silenced" to silenced)
              )
            }
          }
        }
        am.registerAudioRecordingCallback(cb, Handler(Looper.getMainLooper()))
        recordingCallback = cb
      }
      null
    }

    // The segment roll used to be a JS setTimeout. React Native suspends those
    // when the activity is backgrounded, so the native duration cap stopped the
    // recorder on time and nothing ever restarted it: a screen-off take kept
    // its first segment and recorded nothing for the rest of the session. This
    // timer runs on its own thread and fires regardless of what RN is doing.
    //
    // One-shot on purpose. The caller re-arms once the next segment is
    // actually recording, so a tick that arrives late cannot queue a burst of
    // rolls behind it.
    Function("scheduleSegment") { delayMs: Int, token: Int ->
      val h = ensureSegHandler()
      segRunnable?.let { h.removeCallbacks(it) }
      segSeq += 1
      val seq = segSeq
      val r = Runnable {
        // A cancelled or superseded tick must not fire.
        if (seq == segSeq) {
          this@MixtapeWakelockModule.sendEvent("onSegmentDue", mapOf("token" to token))
        }
      }
      segRunnable = r
      h.postAtTime(r, SystemClock.uptimeMillis() + delayMs.toLong().coerceAtLeast(0L))
      null
    }

    Function("cancelSegment") {
      segRunnable?.let { segHandler?.removeCallbacks(it) }
      segRunnable = null
      segSeq += 1 // invalidate anything already in flight
      null
    }

    // The record screen samples the recorder's level for its activity strip.
    // A JS interval cannot do it with the screen off: React Native pauses its
    // timers in the background, so every screen-off stretch read as unknown.
    // JS still runs when a native event arrives — that is how segments roll
    // with the screen off — and the read itself is one synchronous call, so a
    // native tick is all that was missing. On the segment thread, which the
    // take's wakelock keeps running.
    Function("startMeterTick") { intervalMs: Int ->
      val h = ensureSegHandler()
      meterRunnable?.let { h.removeCallbacks(it) }
      val every = intervalMs.coerceIn(250, 10000).toLong()
      val r = object : Runnable {
        override fun run() {
          this@MixtapeWakelockModule.sendEvent("onMeterTick", mapOf<String, Any>())
          h.postDelayed(this, every)
        }
      }
      meterRunnable = r
      h.postDelayed(r, every)
      null
    }

    Function("stopMeterTick") {
      meterRunnable?.let { segHandler?.removeCallbacks(it) }
      meterRunnable = null
      null
    }

    OnDestroy {
      meterRunnable?.let { segHandler?.removeCallbacks(it) }
      segRunnable?.let { segHandler?.removeCallbacks(it) }
      segThread?.quitSafely()
      segThread = null
      segHandler = null
    }

    Function("stopSilenceWatch") {
      val context = appContext.reactContext
      val cb = recordingCallback
      if (context != null && cb != null) {
        val am = context.getSystemService(Context.AUDIO_SERVICE) as AudioManager
        am.unregisterAudioRecordingCallback(cb)
      }
      recordingCallback = null
      lastSilenced = false
      baselineSessions = emptySet()
      null
    }

    // Why this exists: expo-audio reports metering of -160.0 dB on this phone
    // while the files it writes measure -22 to -25 dBFS. In its recorder,
    // -160.0 is not a measurement but the sentinel for maxAmplitude == 0, and
    // the read is wrapped in a catch-all that turns a thrown exception into
    // the same 0. So from JS the two cases are indistinguishable: a device
    // whose MediaRecorder genuinely reports no amplitude, and one where the
    // call is throwing. The first needs a different capture API to get a live
    // level at all; the second is a wrapper bug and costs nothing to work
    // around. This runs our own MediaRecorder with the same encoder settings
    // as a real take and reports the raw numbers, so the question is settled
    // by measurement instead of inference.
    //
    // Takes the microphone for its duration, so it cannot run during a take:
    // that case returns the exception rather than hiding it, which is itself
    // the answer.
    // Loudness of a finished audio file, per window: the mean square of its
    // decoded samples, one value per windowMs (the last window is partial and
    // its length is lastMs). The record screen measures each chunk as soon as
    // it is closed, which shows what was actually written to disk rather than
    // what the microphone was reporting live — and covers stretches where no
    // live reading was taken. A separate thread: a three-minute chunk decodes
    // well under a second, but not on the JS or main thread.
    AsyncFunction("measureAudio") { uri: String, windowMs: Int, promise: Promise ->
      Thread {
        val path = if (uri.startsWith("file://")) android.net.Uri.parse(uri).path ?: uri else uri
        promise.resolve(measure(path, windowMs.coerceIn(100, 60000)))
      }.start()
    }

    AsyncFunction("probeMicLevels") { durationMs: Int, promise: Promise ->
      val context = appContext.reactContext
      if (context == null) {
        promise.resolve(mapOf("error" to "no context"))
      } else {
        Thread {
          val file = java.io.File(context.cacheDir, "mic-probe.m4a")
          var recorder: android.media.MediaRecorder? = null
          val samples = mutableListOf<Int>()
          var error: String? = null
          var threw: String? = null
          try {
            recorder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
              android.media.MediaRecorder(context)
            } else {
              @Suppress("DEPRECATION")
              android.media.MediaRecorder()
            }
            recorder.setAudioSource(android.media.MediaRecorder.AudioSource.MIC)
            recorder.setOutputFormat(android.media.MediaRecorder.OutputFormat.MPEG_4)
            recorder.setAudioEncoder(android.media.MediaRecorder.AudioEncoder.AAC)
            recorder.setAudioSamplingRate(44100)
            recorder.setAudioChannels(1)
            recorder.setAudioEncodingBitRate(128000)
            recorder.setOutputFile(file.absolutePath)
            recorder.prepare()
            recorder.start()
            // First read after start() is documented to be meaningless: it
            // returns the peak since the recorder was created. Discard it so
            // the samples are all real windows.
            try { recorder.maxAmplitude } catch (e: Exception) {}
            val until = SystemClock.elapsedRealtime() + durationMs.coerceIn(500, 20000)
            while (SystemClock.elapsedRealtime() < until) {
              Thread.sleep(200)
              try {
                samples.add(recorder.maxAmplitude)
              } catch (e: Exception) {
                if (threw == null) threw = "${e.javaClass.simpleName}: ${e.message}"
                samples.add(-1)
              }
            }
            recorder.stop()
          } catch (e: Exception) {
            error = "${e.javaClass.simpleName}: ${e.message}"
          } finally {
            try { recorder?.release() } catch (e: Exception) {}
          }
          val bytes = if (file.exists()) file.length() else 0L
          // Self-test of measureAudio on a file this probe just recorded, so
          // one tap on the phone shows whether chunk decoding works there.
          val decoded = if (error == null && bytes > 0) measure(file.absolutePath, 1000) else null
          try { file.delete() } catch (e: Exception) {}
          promise.resolve(
            mapOf(
              "samples" to samples,
              "max" to (samples.maxOrNull() ?: 0),
              "nonZero" to samples.count { it > 0 },
              "threw" to threw,
              "error" to error,
              "bytes" to bytes.toInt(),
              "sdk" to Build.VERSION.SDK_INT,
              "device" to "${Build.MANUFACTURER} ${Build.MODEL}",
              "fileDb" to (decoded?.get("ms") as? List<*>)?.map { m -> Math.round(10 * Math.log10((m as Double) + 1e-10)) },
              "fileError" to decoded?.get("error")
            )
          )
        }.start()
      }
    }
  }

  private fun checkStopIntent(intent: Intent) {
    if (!intent.getBooleanExtra(MixtapeRecordingService.EXTRA_STOP, false)) return
    val forTake = intent.getLongExtra(MixtapeRecordingService.EXTRA_TAKE_ID, -1L)
    // Consumed here and on the activity's own intent, or every later return
    // to the app would stop again.
    intent.removeExtra(MixtapeRecordingService.EXTRA_STOP)
    appContext.currentActivity?.let { activity ->
      if (activity.intent?.hasExtra(MixtapeRecordingService.EXTRA_STOP) == true) {
        activity.intent = Intent(activity.intent).apply {
          removeExtra(MixtapeRecordingService.EXTRA_STOP)
          removeExtra(MixtapeRecordingService.EXTRA_TAKE_ID)
        }
      }
    }
    // A Stop from an earlier take, replayed: the take it was for has ended.
    val current = MixtapeRecordingService.takeId
    if (current == 0L || forTake != current) return
    stopRequested = true
    sendEvent("onStopRequested", mapOf<String, Any>())
  }

  private fun updateNotification(context: Context, text: String) {
    val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
    nm.notify(
      MixtapeRecordingService.NOTIFICATION_ID,
      MixtapeRecordingService.buildNotification(context, text)
    )
  }

  private fun ensureSegHandler(): Handler {
    var h = segHandler
    if (h == null) {
      val t = HandlerThread("mixtape-segments").also { it.start() }
      h = Handler(t.looper)
      segThread = t
      segHandler = h
    }
    return h
  }

  /**
   * The recording configurations plausibly belonging to this app.
   *
   * A non-privileged AudioRecordingCallback is not handed only its own
   * recordings: RecordingActivityMonitor.dispatchCallbacks sends every active
   * configuration, passed through AudioRecordingConfiguration.anonymizedCopy,
   * which clears the uid and package name and nothing else. So the obvious
   * `configs.any { it.isClientSilenced }` reports another app losing the
   * microphone as this take losing it, and the recording screen then tells the
   * user that nothing is being recorded while the take is perfectly fine.
   *
   * Identity has to be reconstructed, because expo-audio records through
   * MediaRecorder, which — unlike AudioRecord — never exposes an audio session
   * id, so there is no id of ours to compare against. What is left is
   * difference: anything already capturing when the watch was armed is
   * somebody else's, and the session that appears afterwards is the take. The
   * watch is armed before the recorder starts, so the baseline is clean, and a
   * segment roll gets a new session id, which this picks up for free.
   *
   * Narrowed further by source and format when that leaves anything, since a
   * take is MIC at 44.1kHz mono: an unrelated app starting mid-take is then
   * excluded too, unless it happens to record exactly the same way. A field
   * that comes back unset is treated as a match rather than a mismatch.
   */
  private fun mineOnly(
    configs: List<AudioRecordingConfiguration>?
  ): List<AudioRecordingConfiguration> {
    val fresh = (configs ?: return emptyList())
      .filter { it.clientAudioSessionId !in baselineSessions }
    val exact = fresh.filter {
      val f = it.clientFormat
      it.clientAudioSource == MediaRecorder.AudioSource.MIC &&
        (f.sampleRate == 0 || f.sampleRate == 44100) &&
        (f.channelCount == 0 || f.channelCount == 1)
    }
    return if (exact.isNotEmpty()) exact else fresh
  }

  /**
   * Decodes an AAC/MP4 file and returns mean squares per window, as
   * {ms: List<Double>, windowMs, lastMs, sampleRate, channels} or {error}.
   * The standard extractor → decoder loop; output may be 16-bit or float PCM
   * depending on the decoder, and both are handled.
   */
  private fun measure(path: String, windowMs: Int): Map<String, Any?> {
    var ex: MediaExtractor? = null
    var codec: MediaCodec? = null
    try {
      ex = MediaExtractor()
      ex.setDataSource(path)
      var track = -1
      for (i in 0 until ex.trackCount) {
        if (ex.getTrackFormat(i).getString(MediaFormat.KEY_MIME)?.startsWith("audio/") == true) { track = i; break }
      }
      if (track < 0) return mapOf("error" to "no audio track")
      ex.selectTrack(track)
      val inFmt = ex.getTrackFormat(track)
      var rate = inFmt.getInteger(MediaFormat.KEY_SAMPLE_RATE)
      var channels = inFmt.getInteger(MediaFormat.KEY_CHANNEL_COUNT)
      var isFloat = false
      val dec = MediaCodec.createDecoderByType(inFmt.getString(MediaFormat.KEY_MIME)!!)
      codec = dec
      dec.configure(inFmt, null, null, 0)
      dec.start()
      val out = ArrayList<Double>()
      var acc = 0.0
      var count = 0L
      fun perWindow() = rate.toLong() * channels * windowMs / 1000
      var window = perWindow()
      val info = MediaCodec.BufferInfo()
      var inputDone = false
      var outputDone = false
      var idle = 0
      while (!outputDone) {
        if (!inputDone) {
          val ib = dec.dequeueInputBuffer(10000)
          if (ib >= 0) {
            val buf = dec.getInputBuffer(ib)!!
            val n = ex.readSampleData(buf, 0)
            if (n < 0) {
              dec.queueInputBuffer(ib, 0, 0, 0, MediaCodec.BUFFER_FLAG_END_OF_STREAM)
              inputDone = true
            } else {
              dec.queueInputBuffer(ib, 0, n, ex.sampleTime, 0)
              ex.advance()
            }
          }
        }
        val ob = dec.dequeueOutputBuffer(info, 10000)
        if (ob >= 0) {
          idle = 0
          val buf = dec.getOutputBuffer(ob)!!
          buf.position(info.offset)
          buf.limit(info.offset + info.size)
          buf.order(java.nio.ByteOrder.LITTLE_ENDIAN)
          if (isFloat) {
            val fb = buf.asFloatBuffer()
            while (fb.hasRemaining()) {
              val v = fb.get().toDouble()
              acc += v * v; count++
              if (count >= window) { out.add(acc / count); acc = 0.0; count = 0 }
            }
          } else {
            val sb = buf.asShortBuffer()
            while (sb.hasRemaining()) {
              val v = sb.get() / 32768.0
              acc += v * v; count++
              if (count >= window) { out.add(acc / count); acc = 0.0; count = 0 }
            }
          }
          dec.releaseOutputBuffer(ob, false)
          if (info.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM != 0) outputDone = true
        } else if (ob == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
          val f = dec.outputFormat
          rate = f.getInteger(MediaFormat.KEY_SAMPLE_RATE)
          channels = f.getInteger(MediaFormat.KEY_CHANNEL_COUNT)
          isFloat = Build.VERSION.SDK_INT >= Build.VERSION_CODES.N &&
            f.containsKey(MediaFormat.KEY_PCM_ENCODING) &&
            f.getInteger(MediaFormat.KEY_PCM_ENCODING) == AudioFormat.ENCODING_PCM_FLOAT
          window = perWindow()
        } else if (inputDone && ++idle > 500) {
          // Five seconds with no output after the input ended: a decoder that
          // never signals end of stream must not hold this thread forever.
          break
        }
      }
      val lastMs = if (count > 0) count * 1000.0 / (rate.toDouble() * channels) else 0.0
      if (count > 0) out.add(acc / count)
      return mapOf("ms" to out, "windowMs" to windowMs, "lastMs" to lastMs, "sampleRate" to rate, "channels" to channels)
    } catch (e: Exception) {
      return mapOf("error" to "${e.javaClass.simpleName}: ${e.message}")
    } finally {
      try { codec?.stop() } catch (e: Exception) {}
      try { codec?.release() } catch (e: Exception) {}
      try { ex?.release() } catch (e: Exception) {}
    }
  }

  private fun typeName(type: Int) = when (type) {
    AudioDeviceInfo.TYPE_BUILTIN_MIC -> "builtin"
    AudioDeviceInfo.TYPE_USB_DEVICE -> "usb"
    AudioDeviceInfo.TYPE_USB_HEADSET -> "usb-headset"
    AudioDeviceInfo.TYPE_USB_ACCESSORY -> "usb-accessory"
    AudioDeviceInfo.TYPE_WIRED_HEADSET -> "wired"
    AudioDeviceInfo.TYPE_BLUETOOTH_SCO -> "bluetooth"
    26 /* TYPE_BLE_HEADSET, API 31 */ -> "ble"
    AudioDeviceInfo.TYPE_TELEPHONY -> "telephony"
    else -> "other-$type"
  }

  companion object {
    private val EXTERNAL_TYPES = setOf(
      AudioDeviceInfo.TYPE_USB_DEVICE,
      AudioDeviceInfo.TYPE_USB_HEADSET,
      AudioDeviceInfo.TYPE_USB_ACCESSORY,
      AudioDeviceInfo.TYPE_WIRED_HEADSET,
      AudioDeviceInfo.TYPE_BLUETOOTH_SCO
    )
  }
}
