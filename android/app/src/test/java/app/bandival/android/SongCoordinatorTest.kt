package app.bandival.android

import app.bandival.android.live.SongCoordinator
import app.bandival.android.live.SongCoordinator.SongChange
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SongCoordinatorTest {
    private var time = 1_000_000L
    private fun phone(session: Int = 1) = SongCoordinator(session) { time }
    private fun song(index: Int, id: String? = null) = SongChange(index, id)
    private fun SongCoordinator.radio(session: Int, generation: Int, index: Int, click: Boolean = false, wifi: Boolean = false, id: String? = null) =
        onRadio(session, generation, click, song(index, id), if (wifi) "Lena" else null, wifi)

    @Test
    fun followsSongChangesWithoutClickAndOnlyRealOnes() {
        val phone = phone()
        assertNull(phone.otherLeader(false))
        assertEquals(song(1), phone.radio(2, 10, 1))
        repeat(20) { time += 100; assertNull(phone.radio(2, 10, 1)) } // repeated packets do not pull back who looks ahead
        assertEquals("", phone.otherLeader(false))
        assertEquals(song(2), phone.radio(2, 10, 2))
        assertEquals(song(1), phone.radio(2, 10, 1)) // back again counts as a change, too
    }

    @Test
    fun nobodyLeadsAfterTheLeaderIsGone() {
        val phone = phone()
        phone.radio(2, 10, 1)
        time += SongCoordinator.RADIO_TIMEOUT_MS - 1
        assertEquals("", phone.otherLeader(false))
        time += 1
        assertNull(phone.otherLeader(false))
        phone.radio(3, 11, 4)
        phone.onRadioGone(3)
        assertNull(phone.otherLeader(false))
    }

    @Test
    fun twoLeadersThatMeetAgreeOnTheNewerOne() {
        val a = phone(1)
        val b = phone(2)
        a.claim(100, click = false)
        b.claim(105, click = false)
        assertNull(b.radio(1, 100, 3))
        assertTrue(b.leads)
        assertEquals(song(6), a.radio(2, 105, 6))
        assertFalse(a.leads)
    }

    @Test
    fun sameSecondIsDecidedTheSameWayOnBothPhones() {
        val a = phone(1)
        val b = phone(2)
        a.claim(100, click = false)
        b.claim(100, click = false)
        a.radio(2, 100, 0)
        b.radio(1, 100, 0)
        assertEquals(1, listOf(a, b).count { it.leads })
    }

    @Test
    fun runningClickBeatsSongLeadership() {
        val clicker = phone(1)
        clicker.claim(100, click = true)
        assertNull(clicker.radio(2, 200, 5)) // newer, but only turning pages
        assertTrue(clicker.leads)
        val reader = phone(3)
        reader.claim(300, click = false)
        assertEquals(song(2), reader.radio(1, 100, 2, click = true))
        assertFalse(reader.leads)
    }

    @Test
    fun outdatedBluetoothPacketsDoNotFlipThePageBack() {
        val phone = phone()
        assertEquals(song(2, "a"), phone.radio(2, 10, 2, wifi = true, id = "a"))
        assertEquals(song(3, "b"), phone.radio(2, 10, 3, wifi = true, id = "b"))
        time += 200
        assertNull(phone.radio(2, 10, 2)) // still carries the old song until the next beat
        time += 200
        assertNull(phone.radio(2, 10, 3, wifi = true, id = "b"))
        // Out of the Wi-Fi: Bluetooth takes over.
        time += 3_100
        assertEquals(song(4), phone.radio(2, 10, 4))
    }

    @Test
    fun serverIsOnlyUsedWithoutRadioLeaderAndNeverJumpsBackToAnOldSong() {
        val phone = phone()
        assertEquals(song(1, "x"), phone.onServer(song(1, "x"), null, ownDevice = false, newerThanOwn = false)) // joining late
        assertNull(phone.otherLeader(true)) // nobody leads any more, the next one may
        phone.radio(2, 10, 5)
        assertNull(phone.onServer(song(2, "y"), "Web", ownDevice = false, newerThanOwn = false))
        time += SongCoordinator.RADIO_TIMEOUT_MS
        // The radio leader left: the unchanged (old) server song must not be opened now.
        assertNull(phone.onServer(song(2, "y"), "Web", ownDevice = false, newerThanOwn = false))
        assertEquals("Web", phone.otherLeader(true))
        assertNull(phone.otherLeader(false))
        assertEquals(song(3, "z"), phone.onServer(song(3, "z"), "Web", ownDevice = false, newerThanOwn = false))
    }

    @Test
    fun aBrowserTakesOverOnlyWithANewerState() {
        val phone = phone()
        phone.claim(10, click = false)
        assertNull(phone.onServer(song(1), "Web", ownDevice = false, newerThanOwn = false))
        assertTrue(phone.leads)
        assertNull(phone.onServer(song(2), "Ich", ownDevice = true, newerThanOwn = false))
        assertTrue(phone.leads)
        assertEquals(song(3), phone.onServer(song(3), "Web", ownDevice = false, newerThanOwn = true))
        assertFalse(phone.leads)
    }

    @Test
    fun generationsWrapAround() {
        assertTrue(SongCoordinator.isNewer(3, 65_530))
        assertFalse(SongCoordinator.isNewer(65_530, 3))
        assertFalse(SongCoordinator.isNewer(7, 7))
    }
}
