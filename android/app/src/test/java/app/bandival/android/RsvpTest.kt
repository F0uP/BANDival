package app.bandival.android

import app.bandival.android.data.AppJson
import app.bandival.android.data.NotificationsResponse
import app.bandival.android.notify.RsvpRequest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test
import java.time.Instant

class RsvpTest {
    private val event = "0b1c2d3e-4f50-4a6b-8c7d-9e0f1a2b3c4d"
    private val now = Instant.parse("2026-12-23T12:00:00Z")

    private fun request(payload: String) =
        RsvpRequest.from(AppJson.decodeFromString(NotificationsResponse.serializer(), """{"notifications":[{"id":"n","title":"t","createdAt":"x","payload":$payload}]}""").notifications.single().payload, now)

    @Test
    fun buttonsOnlyForEventsThatHaveNotStarted() {
        assertEquals(RsvpRequest(event, Instant.parse("2026-12-24T19:00:00Z")), request("""{"eventId":"$event","rsvpUntil":"2026-12-24T19:00:00.000Z"}"""))
        assertNull(request("""{"eventId":"$event","rsvpUntil":"2026-12-23T11:59:59.000Z"}"""))
        assertNotNull(request("""{"eventId":"$event","rsvpUntil":"2026-12-23T12:00:01.000Z"}"""))
    }

    @Test
    fun noButtonsForOtherOrBrokenPayloads() {
        assertNull(request("null"))
        assertNull(request("""{"eventId":"$event"}"""))
        assertNull(request("""{"eventId":"../../auth/logout","rsvpUntil":"2026-12-24T19:00:00.000Z"}"""))
        assertNull(request("""{"eventId":"$event","rsvpUntil":"bald"}"""))
        assertNull(request("""{"eventId":{"x":1},"rsvpUntil":null}"""))
    }
}
