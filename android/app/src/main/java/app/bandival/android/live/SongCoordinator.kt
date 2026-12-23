package app.bandival.android.live

/**
 * Who leads the SONGS of the set – with or without a running click. Pure logic without Android classes (unit-tested).
 *
 * - The first device that changes the song leads; starting a click takes the lead, too.
 * - Everybody else follows its song changes and may look ahead without pulling the band along.
 * - When the leader leaves, nobody leads: the next device that changes the song takes over.
 *
 * Sources: the stage radio (Bluetooth and Wi-Fi share session and generation, works offline) and the Bandival
 * server for browsers. While a radio leader is around, the server is ignored – its state may be outdated because
 * the leader has no internet.
 */
class SongCoordinator(private val session: Int, private val now: () -> Long = System::currentTimeMillis) {
    data class SongChange(val index: Int, val songId: String?)

    private data class Claim(val session: Int, val generation: Int, val click: Boolean)
    private class RadioLeader(val claim: Claim, val name: String?, val seenAt: Long, val wifiAt: Long, val song: SongChange)

    private var own: Claim? = null
    private var radio: RadioLeader? = null
    private var serverLeader: String? = null
    private var serverSong: SongChange? = null
    private var lastFollowed: SongChange? = null

    /** This phone leads the songs. */
    val leads: Boolean @Synchronized get() = own != null

    private fun freshRadio(): RadioLeader? = radio?.takeIf { now() - it.seenAt < RADIO_TIMEOUT_MS }

    /** Another device leads (its name if known, "" otherwise) – null if nobody or this phone does. */
    @Synchronized
    fun otherLeader(serverConnected: Boolean): String? = when {
        own != null -> null
        else -> freshRadio()?.let { it.name.orEmpty() } ?: serverLeader?.takeIf { serverConnected }
    }

    @Synchronized
    fun claim(generation: Int, click: Boolean) {
        own = Claim(session, generation, click)
        lastFollowed = null
    }

    @Synchronized
    fun release() {
        own = null
    }

    /**
     * A leader was heard on the stage radio. Returns the song to go to, or null if nothing changed.
     * [wifi] packets arrive at once, Bluetooth carries the new song only from the next beat on: while both are
     * heard, only Wi-Fi moves the song – otherwise the page would jump back and forth.
     */
    @Synchronized
    fun onRadio(remoteSession: Int, generation: Int, click: Boolean, song: SongChange, name: String?, wifi: Boolean): SongChange? {
        if (remoteSession == session) return null
        val claim = Claim(remoteSession, generation, click)
        own?.let { if (beats(claim, it)) own = null else return null }
        val known = freshRadio()
        // Two leaders at once (they did not hear each other so far): only the stronger one counts.
        if (known != null && known.claim.session != remoteSession && !beats(claim, known.claim)) return null
        val previous = radio?.takeIf { it.claim.session == remoteSession }
        val time = now()
        val wifiAt = if (wifi) time else previous?.wifiAt ?: Long.MIN_VALUE / 2
        val outdated = !wifi && previous != null && time - wifiAt < WIFI_PRIORITY_MS
        val current = if (outdated) previous.song else song
        radio = RadioLeader(claim, name ?: previous?.name, time, wifiAt, current)
        if (previous != null && same(previous.song, current)) return null
        return follow(current)
    }

    /** The radio leader said goodbye. */
    @Synchronized
    fun onRadioGone(remoteSession: Int) {
        if (radio?.claim?.session == remoteSession) radio = null
    }

    /**
     * State of the server. [leader]: name of another leading device, null if nobody leads. [newerThanOwn]: the
     * state was published after this phone took the lead – then the other device took over (e.g. in a browser).
     */
    @Synchronized
    fun onServer(song: SongChange?, leader: String?, ownDevice: Boolean, newerThanOwn: Boolean): SongChange? {
        serverLeader = leader.takeUnless { ownDevice }
        if (song == null) return null
        val changed = serverSong?.let { !same(it, song) } ?: true
        serverSong = song
        if (ownDevice) return null
        if (own != null) {
            if (leader == null || !newerThanOwn) return null
            own = null
        }
        if (freshRadio() != null || !changed) return null
        return follow(song)
    }

    private fun follow(song: SongChange): SongChange? {
        if (lastFollowed?.let { same(it, song) } == true) return null // already there via another source
        lastFollowed = song
        return song
    }

    private fun same(a: SongChange, b: SongChange): Boolean = if (a.songId != null && b.songId != null) a.songId == b.songId else a.index == b.index

    /** A running click beats pure song leadership; otherwise the newer start wins (session as tie-break). */
    private fun beats(challenger: Claim, holder: Claim): Boolean = when {
        challenger.click != holder.click -> challenger.click
        challenger.generation != holder.generation -> isNewer(challenger.generation, holder.generation)
        else -> challenger.session > holder.session
    }

    companion object {
        /** A leader that is not heard any more for this long has left the stage. */
        const val RADIO_TIMEOUT_MS = 8_000L
        private const val WIFI_PRIORITY_MS = 3_000L

        /** Generations are 16-bit counters that wrap around. */
        fun isNewer(candidate: Int, reference: Int): Boolean = (candidate - reference + 65536) % 65536 in 1..32767
    }
}
