package app.bandival.android.live

import app.bandival.android.data.ApiClient
import app.bandival.android.data.AppJson
import app.bandival.android.data.LiveHello
import app.bandival.android.data.LiveMetronomeState
import app.bandival.android.data.LivePing
import app.bandival.android.data.LivePresence
import app.bandival.android.data.LiveState
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import okhttp3.Request
import okhttp3.Response
import okhttp3.sse.EventSource
import okhttp3.sse.EventSourceListener
import okhttp3.sse.EventSources
import java.util.UUID
import java.util.concurrent.TimeUnit

/**
 * Live stage sync over Server-Sent Events – same protocol as the web live mode.
 * - reconnects automatically (OkHttp's EventSource does not, unlike the browser's)
 * - measures the clock offset NTP-style via /api/live/time (lowest round trips win) like the web client;
 *   a one-way timestamp from an SSE event would be off by the network delay
 */
class LiveSync(private val api: ApiClient, private val setlistId: String, private val onState: (LiveState?, Long) -> Unit) {
    /** Identifies this app instance as click leader (the same person may follow on a second device). */
    val deviceId: String = UUID.randomUUID().toString()

    private var source: EventSource? = null
    private var scope: CoroutineScope? = null
    private var reconnectJob: Job? = null
    @Volatile private var wanted = false
    private var failures = 0

    private val _connected = MutableStateFlow(false)
    val connected: StateFlow<Boolean> = _connected
    private val _presence = MutableStateFlow<List<LivePresence>>(emptyList())
    val presence: StateFlow<List<LivePresence>> = _presence
    private val _remote = MutableStateFlow<LiveState?>(null)
    val remote: StateFlow<LiveState?> = _remote

    /** serverTime - localTime */
    @Volatile var clockOffsetMs: Long = 0
        private set
    @Volatile private var offsetMeasured = false

    fun connect() {
        disconnect()
        wanted = true
        val created = CoroutineScope(Dispatchers.IO + SupervisorJob())
        scope = created
        open()
        // Clock sync now and every 30 s; afterwards the current state is applied again with the better offset.
        created.launch {
            while (isActive) {
                measureOffset()?.let { offset ->
                    clockOffsetMs = offset
                    offsetMeasured = true
                    _remote.value?.let { onState(it, clockOffsetMs) }
                }
                delay(30_000)
            }
        }
    }

    private fun open() {
        if (!wanted) return
        val client = api.http.newBuilder().readTimeout(0, TimeUnit.MILLISECONDS).build()
        val request = Request.Builder()
            .url(api.absolute("/api/live/$setlistId?device=$deviceId"))
            .header("Accept", "text/event-stream")
            .build()
        source = EventSources.createFactory(client).newEventSource(request, object : EventSourceListener() {
            override fun onOpen(eventSource: EventSource, response: Response) {
                failures = 0
                _connected.value = true
            }

            override fun onEvent(eventSource: EventSource, id: String?, type: String?, data: String) {
                runCatching {
                    when (type) {
                        "hello" -> {
                            val hello = AppJson.decodeFromString(LiveHello.serializer(), data)
                            // Rough offset until the round-trip measurement is available.
                            if (!offsetMeasured) clockOffsetMs = hello.serverTime - System.currentTimeMillis()
                            _remote.value = hello.state
                            onState(hello.state, clockOffsetMs)
                        }
                        "ping" -> {
                            if (!offsetMeasured) clockOffsetMs = AppJson.decodeFromString(LivePing.serializer(), data).serverTime - System.currentTimeMillis()
                            // Keep-alive: the connection (and with it the followed state) is still valid.
                            onState(_remote.value, clockOffsetMs)
                        }
                        "presence" -> _presence.value = AppJson.decodeFromString(ListSerializer(LivePresence.serializer()), data)
                        "state" -> {
                            val state = if (data == "null") null else AppJson.decodeFromString(LiveState.serializer(), data)
                            _remote.value = state
                            onState(state, clockOffsetMs)
                        }
                    }
                }
            }

            override fun onClosed(eventSource: EventSource) {
                _connected.value = false
                scheduleReconnect()
            }

            override fun onFailure(eventSource: EventSource, t: Throwable?, response: Response?) {
                _connected.value = false
                scheduleReconnect()
            }
        })
    }

    /** Exponential backoff: 1 s, 2 s, 4 s … max. 30 s. */
    private fun scheduleReconnect() {
        if (!wanted) return
        val current = scope ?: return
        if (reconnectJob?.isActive == true) return
        failures = (failures + 1).coerceAtMost(6)
        val wait = (1000L shl (failures - 1)).coerceAtMost(30_000L)
        reconnectJob = current.launch {
            delay(wait)
            source?.cancel()
            open()
        }
    }

    /** NTP-style: several round trips, the ones with the lowest round-trip time win. Null if unreachable. */
    private fun measureOffset(samples: Int = 6): Long? {
        val results = mutableListOf<Pair<Double, Double>>() // offset, rtt
        repeat(samples) {
            val sent = System.nanoTime()
            val response = runCatching {
                api.http.newCall(Request.Builder().url(api.absolute("/api/live/time")).header("Cache-Control", "no-store").build()).execute()
            }.getOrNull() ?: return results.minByOrNull { it.second }?.first?.toLong()
            response.use {
                val received = System.nanoTime()
                val receivedWall = System.currentTimeMillis()
                val body = it.body.string()
                val serverTime = runCatching { AppJson.decodeFromString(LivePing.serializer(), body).serverTime }.getOrNull() ?: return@use
                val rtt = (received - sent) / 1e6
                results += (serverTime - (receivedWall - rtt / 2)) to rtt
            }
        }
        val best = results.sortedBy { it.second }.take(3)
        return if (best.isEmpty()) null else best.map { it.first }.average().toLong()
    }

    fun disconnect() {
        wanted = false
        reconnectJob?.cancel()
        reconnectJob = null
        source?.cancel()
        source = null
        scope?.cancel()
        scope = null
        _connected.value = false
    }

    suspend fun publish(index: Int, songId: String?, metronome: LiveMetronomeState?, includeMetronome: Boolean, message: String? = null, end: Boolean = false) {
        runCatching {
            api.send("POST", "/api/live/$setlistId", buildJsonObject {
                put("index", index)
                if (songId == null) put("songId", JsonNull) else put("songId", songId)
                if (includeMetronome) {
                    if (metronome == null) {
                        put("metronome", JsonNull)
                    } else {
                        put("metronome", AppJson.encodeToJsonElement(LiveMetronomeState.serializer(), metronome.copy(gridStartEpochMs = metronome.gridStartEpochMs + clockOffsetMs)))
                    }
                }
                if (message != null) put("message", message)
                if (end) put("end", true)
                put("deviceId", deviceId)
            })
        }
    }
}
