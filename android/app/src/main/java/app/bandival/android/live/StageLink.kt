package app.bandival.android.live

import android.content.Context
import android.os.SystemClock
import app.bandival.android.data.ApiClient
import app.bandival.android.data.LiveMetronomeState
import app.bandival.android.data.LiveState
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import kotlin.random.Random

/** A click that another device is leading, converted to this phone's clock. */
data class RemoteClick(
    val source: Source,
    val leaderName: String,
    val key: String,
    val bpm: Double,
    val beatsPerBar: Int,
    val beatUnit: Int,
    val countInBars: Int,
    val gridStartLocalMs: Long,
    val sameSetlist: Boolean,
    val songIndex: Int?,
    val songId: String?,
    /** Estimated accuracy in ms. */
    val accuracyMs: Int?,
) {
    enum class Source(val label: String) { Wifi("WLAN"), Bluetooth("Bluetooth"), Server("Server") }
}

/** Song everybody should open; [seq] makes every request unique (the same song may be requested again later). */
data class SongTarget(val seq: Long, val index: Int, val songId: String?)

/** Who leads the songs right now. */
sealed interface SongLead {
    data object Nobody : SongLead
    data object Own : SongLead
    data class Other(val name: String) : SongLead
}

/**
 * Zero-config stage link. Whoever starts the click becomes the leader; every other phone in live mode
 * follows automatically – via Bluetooth LE broadcast (always, no pairing), via UDP when the phones share
 * a Wi-Fi (more precise), and via the Bandival server when it is reachable (for web clients).
 * Song changes use the same three ways, with or without a running click (see [SongCoordinator]).
 */
class StageLink(context: Context, private val api: ApiClient, private val setlistId: String, deviceName: String) {
    private val session = Random.nextInt(1, 65536)
    private val beacon = StageBeacon(context)
    private val estimator = BeaconGridEstimator()
    private val wifi = LocalSync(context, session, deviceName)
    private var server: LiveSync? = null
    private val setlistHash = StageBeacon.setlistHash(setlistId)
    private var scope: CoroutineScope? = null

    private var generation = 0
    @Volatile private var leading: Payload? = null
    private data class Payload(val config: MetronomeConfig, val gridStart: Long, val songIndex: Int, val songId: String?, val running: Boolean)

    private val _remote = MutableStateFlow<RemoteClick?>(null)
    val remote: StateFlow<RemoteClick?> = _remote
    private val _isLeading = MutableStateFlow(false)
    val isLeading: StateFlow<Boolean> = _isLeading
    val radioError: StateFlow<String?> get() = beacon.error

    private val songs = SongCoordinator(session)
    private val _songTarget = MutableStateFlow<SongTarget?>(null)
    val songTarget: StateFlow<SongTarget?> = _songTarget
    private val _songLead = MutableStateFlow<SongLead>(SongLead.Nobody)
    val songLead: StateFlow<SongLead> = _songLead
    private var wifiMessage: String? = null
    private var wifiMessageAt = 0L
    private var serverMessage: String? = null
    private val _message = MutableStateFlow<String?>(null)
    /** Announcement to everybody (Wi-Fi or server) – also without a running click. */
    val message: StateFlow<String?> = _message
    /** When this phone took the lead: only newer server states can take it over. */
    private var claimedAt = 0L

    private var bleRemote: RemoteClick? = null
    private var bleSeenAt = 0L
    private var wifiRemote: RemoteClick? = null
    private var wifiSeenAt = 0L
    private var serverRemote: RemoteClick? = null
    private var serverSeenAt = 0L
    /** Highest generation seen from another leader – a newer click start takes over the stage. */
    private var lastRemoteGeneration: Int? = null
    /** Our previous generation – two starts within one second must still get different generations. */
    private var lastOwnGeneration: Int? = null

    fun start(serverAvailable: Boolean) {
        if (scope != null) return
        val created = CoroutineScope(Dispatchers.Default + SupervisorJob())
        scope = created
        beacon.startListening { payload, nanos -> onBeacon(payload, nanos) }
        wifi.onRemote = { remote -> onWifi(remote) }
        wifi.start()
        if (serverAvailable) {
            val sync = LiveSync(api, setlistId) { state, offset -> onServer(state, offset) }
            sync.connect()
            server = sync
        }
        // Expire stale sources (leader walked away or stopped without us hearing it).
        created.launch {
            while (isActive) {
                delay(1000)
                choose()
                expireWifiMessage()
                updateSongLead()
            }
        }
    }

    /** The leader repeats its packets – an announcement of somebody who left must not stay on the screen. */
    @Synchronized
    private fun expireWifiMessage() {
        if (wifiMessage == null || System.currentTimeMillis() - wifiMessageAt < SongCoordinator.RADIO_TIMEOUT_MS) return
        wifiMessage = null
        _message.value = serverMessage
    }

    private fun elapsedToWall(): Double = System.currentTimeMillis() - SystemClock.elapsedRealtime().toDouble()

    private fun isNewer(candidate: Int, reference: Int): Boolean = SongCoordinator.isNewer(candidate, reference)

    private fun noteGeneration(value: Int) {
        lastRemoteGeneration = lastRemoteGeneration?.let { if (isNewer(value, it)) value else it } ?: value
    }

    /**
     * Strictly increasing: newer than every remote generation AND than our own previous one (tempo changes within
     * the same second would otherwise mix the old and the new grid in the followers' estimators).
     */
    private fun nextGeneration(): Int {
        var candidate = ((System.currentTimeMillis() / 1000) and 0xffff).toInt()
        lastRemoteGeneration?.let { if (!isNewer(candidate, it)) candidate = (it + 1) and 0xffff }
        lastOwnGeneration?.let { if (!isNewer(candidate, it)) candidate = (it + 1) and 0xffff }
        lastOwnGeneration = candidate
        return candidate
    }

    /* ---------- Songs ---------- */

    private fun follow(change: SongCoordinator.SongChange?) {
        if (change != null) _songTarget.value = SongTarget((_songTarget.value?.seq ?: 0) + 1, change.index, change.songId)
    }

    private fun updateSongLead() {
        val other = songs.otherLeader(server?.connected?.value == true)
        _songLead.value = when {
            songs.leads -> SongLead.Own
            other != null -> SongLead.Other(other)
            else -> SongLead.Nobody
        }
    }

    /** Another device leads the songs – this phone may look ahead without pulling the band along. */
    fun othersLeadSongs(): Boolean = songs.otherLeader(server?.connected?.value == true) != null

    /** Songs of a leader heard on the stage radio (same setlist only). */
    private fun onRadioSong(remoteSession: Int, generation: Int, click: Boolean, active: Boolean, song: SongCoordinator.SongChange, name: String?, wifi: Boolean) {
        val led = songs.leads
        if (active) follow(songs.onRadio(remoteSession, generation, click, song, name, wifi)) else songs.onRadioGone(remoteSession)
        // Someone with a stronger claim (running click, newer start) leads now: go quiet.
        if (led && !songs.leads) handOver()
        updateSongLead()
    }

    @Synchronized
    private fun onServer(state: LiveState?, offset: Long) {
        val ownDevice = state?.leaderDevice != null && state.leaderDevice == server?.deviceId
        val metronome = state?.metronome
        // Published after this phone took the lead, by another device: it leads now (e.g. a click started in a browser).
        val newer = state != null && !ownDevice && state.updatedAt - offset > claimedAt
        if (_isLeading.value && newer && state.leaderDevice != null && metronome?.running == true) handOver()
        serverRemote = if (state == null || ownDevice || _isLeading.value || metronome?.running != true) null else RemoteClick(
            RemoteClick.Source.Server, state.leaderName, "server:${state.leaderId}", metronome.bpm, metronome.beatsPerBar, metronome.beatUnit,
            metronome.countInBars, (metronome.gridStartEpochMs - offset).toLong(), true, state.index, state.songId, null,
        )
        serverSeenAt = System.currentTimeMillis()
        val led = songs.leads
        // While our click runs, song changes published by others do not move or replace the click leader.
        if (!_isLeading.value) {
            follow(songs.onServer(state?.let { SongCoordinator.SongChange(it.index, it.songId) }, state?.leaderDevice?.let { state.leaderName }, ownDevice, newer))
            if (led && !songs.leads) handOver()
        }
        serverMessage = state?.message
        _message.value = wifiMessage ?: serverMessage
        choose()
        updateSongLead()
    }

    /**
     * This phone opened another song. It leads the songs if nobody else does – callers ask [othersLeadSongs] first,
     * followers only look ahead.
     */
    @Synchronized
    fun songChanged(songIndex: Int, songId: String?) {
        val current = leading?.takeIf { songs.leads || it.running }
        val running = current?.running == true
        if (!songs.leads) {
            if (!running) generation = nextGeneration()
            songs.claim(generation, click = running)
            claimedAt = System.currentTimeMillis()
        }
        leading = current?.copy(songIndex = songIndex, songId = songId)
            ?: Payload(MetronomeConfig(bpm = 100.0, countInBars = 0), 0, songIndex, songId, running = false)
        // With a click the next beat carries the new song – a packet in between would blur the beat estimate.
        if (!running) beacon.broadcast(payloadFor(0))
        wifi.lead(setlistId, generation, songIndex, songId, liveState(), null, songs = true)
        scope?.launch { server?.publish(songIndex, songId, liveState(), includeMetronome = running) }
        updateSongLead()
    }

    /* ---------- Click ---------- */

    @Synchronized
    private fun onBeacon(payload: StageBeacon.Payload, receivedNanos: Long) {
        if (payload.session == session) return
        val active = payload.running || payload.leadsSongs
        // Someone started a newer click while we lead → hand over.
        if (payload.running && _isLeading.value && isNewer(payload.generation, generation)) handOver()
        if (active) noteGeneration(payload.generation)
        if (payload.setlistHash == setlistHash) {
            onRadioSong(payload.session, payload.generation, payload.running, active, SongCoordinator.SongChange(payload.songIndex, null), null, wifi = false)
        }
        if (!payload.running) {
            if (bleRemote?.key?.startsWith("${payload.session}:") == true) bleRemote = null
            choose()
            return
        }
        val grid = estimator.add(payload, receivedNanos, elapsedToWall()) ?: return
        bleRemote = RemoteClick(
            RemoteClick.Source.Bluetooth, "Bühnen-Funk", "${payload.session}:${payload.generation}", payload.bpm, payload.beatsPerBar, payload.beatUnit,
            if (payload.beatsPerBar > 0) payload.countInBeats / payload.beatsPerBar else 0, grid.toLong(), payload.setlistHash == setlistHash,
            payload.songIndex, null, if (estimator.sampleCount >= 20) 5 else 15,
        )
        bleSeenAt = System.currentTimeMillis()
        choose()
    }

    @Synchronized
    private fun onWifi(remote: LocalSync.Remote) {
        val packet = remote.packet
        val metronome = packet.metronome
        val click = metronome?.running == true
        val active = click || packet.songs
        if (click && _isLeading.value && isNewer(packet.generation, generation)) handOver()
        if (active) noteGeneration(packet.generation)
        if (packet.setlistId == setlistId) {
            onRadioSong(packet.session, packet.generation, click, active, SongCoordinator.SongChange(packet.index, packet.songId), packet.leader, wifi = true)
            wifiMessage = packet.message.takeIf { active }
            wifiMessageAt = System.currentTimeMillis()
            _message.value = wifiMessage ?: serverMessage
        }
        if (metronome == null || !metronome.running) {
            if (wifiRemote?.key?.startsWith("${packet.session}:") == true) wifiRemote = null
            choose()
            return
        }
        val grid = remote.gridStartLocalMs ?: return // wait for the first clock sync
        wifiRemote = RemoteClick(
            RemoteClick.Source.Wifi, packet.leader ?: "Leader", "${packet.session}:${packet.generation}", metronome.bpm, metronome.beatsPerBar, metronome.beatUnit,
            metronome.countInBars, grid.toLong(), packet.setlistId == setlistId, packet.index, packet.songId, remote.bestRttMs?.let { (it / 2).toInt().coerceAtLeast(1) },
        )
        wifiSeenAt = System.currentTimeMillis()
        choose()
    }

    @Synchronized
    private fun choose() {
        val now = System.currentTimeMillis()
        if (_isLeading.value) {
            _remote.value = null
            return
        }
        val wifiFresh = wifiRemote?.takeIf { now - wifiSeenAt < 3000 }
        val bleFresh = bleRemote?.takeIf { now - bleSeenAt < 3000 }
        // The server sends a state only on changes: while the event stream is connected the last state stays
        // valid (pings keep serverSeenAt fresh); without connection it expires after 60 s.
        val serverConnected = server?.connected?.value == true
        val serverFresh = serverRemote?.takeIf { serverConnected || now - serverSeenAt < 60_000 }
        // Prefer Wi-Fi (precise clock sync); Bluetooth and Wi-Fi carry the same leader keys.
        _remote.value = when {
            wifiFresh != null && (bleFresh == null || bleFresh.key == wifiFresh.key) -> wifiFresh.copy(leaderName = wifiFresh.leaderName)
            bleFresh != null -> bleFresh.copy(leaderName = wifiRemote?.takeIf { it.key == bleFresh.key }?.leaderName ?: bleFresh.leaderName)
            else -> serverFresh
        }
    }

    /** This phone starts the click → it leads (click and songs); all others follow. */
    @Synchronized
    fun lead(config: MetronomeConfig, gridStart: Long, songIndex: Int, songId: String?) {
        generation = nextGeneration()
        claimedAt = System.currentTimeMillis()
        songs.claim(generation, click = true)
        val alreadySending = leading?.running == true
        leading = Payload(config, gridStart, songIndex, songId, true)
        _isLeading.value = true
        estimator.reset()
        choose()
        // No running broadcast yet: the Bluetooth payload says "beat n has happened". The first one goes out with
        // the first audible beat (onLeaderBeat) – a pre-roll packet with index 0 made followers ~200 ms early.
        // Starting the advertiser takes a moment: warm it up with a "not running" packet, which followers ignore.
        if (!alreadySending) beacon.broadcast(payloadFor(0).copy(running = false))
        wifi.lead(setlistId, generation, songIndex, songId, liveState(), null, songs = true)
        scope?.launch { server?.publish(songIndex, songId, liveState(), includeMetronome = true) }
        updateSongLead()
    }

    private fun liveState(): LiveMetronomeState? = leading?.takeIf { it.running }?.let {
        LiveMetronomeState(true, it.config.bpm, it.config.beatsPerBar, it.config.beatUnit, it.config.countInBars, it.gridStart.toDouble())
    }

    private fun payloadFor(beatIndex: Long): StageBeacon.Payload {
        val current = leading!!
        return StageBeacon.Payload(
            session, generation, current.running, current.config.bpm, current.config.beatsPerBar, current.config.beatUnit,
            (beatIndex and 0xffff).toInt(), setlistHash, current.songIndex, current.config.countInBars * current.config.beatsPerBar,
            leadsSongs = songs.leads,
        )
    }

    /** Called by the leader on every audible beat – updates the broadcast exactly on the beat. */
    @Synchronized
    fun onLeaderBeat(beat: Beat) {
        if (leading?.running != true) return
        beacon.broadcast(payloadFor(beat.index))
    }

    /** Announcement to everybody. On the stage Wi-Fi only the leader can send it, otherwise the server does. */
    @Synchronized
    fun announce(message: String, songIndex: Int, songId: String?) {
        if (leading != null) wifi.lead(setlistId, generation, songIndex, songId, liveState(), message, songs = songs.leads)
        scope?.launch { server?.publish(songIndex, songId, liveState(), includeMetronome = false, message = message) }
    }

    /** The own click stops. This phone keeps leading the songs until somebody else starts a click or it leaves. */
    @Synchronized
    fun stopLeading() {
        val current = leading?.takeIf { it.running } ?: return
        leading = current.copy(running = false)
        _isLeading.value = false
        songs.claim(generation, click = false)
        beacon.broadcast(payloadFor(0))
        wifi.lead(setlistId, generation, current.songIndex, current.songId, null, null, songs = true)
        scope?.launch { server?.publish(current.songIndex, current.songId, null, includeMetronome = true) }
        updateSongLead()
    }

    /** Another device leads now: tell everybody for a moment that our lead is over, then go quiet. */
    @Synchronized
    private fun handOver() {
        val current = leading ?: return
        val clicked = current.running
        songs.release()
        _isLeading.value = false
        leading = current.copy(running = false)
        beacon.broadcast(payloadFor(0))
        wifi.stopLeading(setlistId, generation)
        scope?.launch {
            delay(2000)
            quietAfterHandOver()
            // Usually the new leader has published its state itself. Only if it cannot reach the server our old
            // click would keep running there – and stopping it in any case would stop the NEW leader's click.
            val state = server?.remote?.value
            if (clicked && !songs.leads && state?.leaderDevice == server?.deviceId && state?.metronome?.running == true) {
                server?.publish(current.songIndex, current.songId, null, includeMetronome = true)
            }
        }
        updateSongLead()
    }

    @Synchronized
    private fun quietAfterHandOver() {
        if (songs.leads || leading?.running == true) return
        beacon.stopBroadcast()
        leading = null
    }

    @Synchronized
    fun close() {
        // Leaving the live mode: the browsers must not keep a "ghost click". (Phones notice it by the missing radio.)
        val last = leading
        val sync = server
        if (last != null && sync != null && songs.leads) {
            CoroutineScope(Dispatchers.IO).launch {
                withTimeoutOrNull(4000) { sync.publish(last.songIndex, last.songId, null, includeMetronome = true) }
            }
        }
        songs.release()
        leading = null
        _isLeading.value = false
        beacon.close()
        wifi.stop()
        server?.disconnect()
        server = null
        scope?.cancel()
        scope = null
    }
}
