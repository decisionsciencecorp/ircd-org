package com.decisionsciencecorp.toight

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class PushChoiceTest {
    private val own = "com.decisionsciencecorp.toight"
    private val ntfy = "io.heckel.ntfy"
    private val other = "org.example.up"

    private fun env(
        fcm: Boolean = true,
        play: Boolean = true,
        dists: List<String> = listOf(own),
        saved: String? = null,
        configured: String? = null,
    ) = PushChoice.Env(fcm, play, own, dists, saved, configured)

    @Test
    fun defaultIsStandard() {
        assertEquals(PushMode.STANDARD, PushChoice.DEFAULT)
        assertEquals(PushMode.STANDARD, PushChoice.current(null, legacyEndpoint = false, legacyFromApp = false))
        // A leftover endpoint from the embedded distributor is not a Private choice.
        assertEquals(PushMode.STANDARD, PushChoice.current(null, legacyEndpoint = true, legacyFromApp = false))
        // Garbage in the store is ignored.
        assertEquals(PushMode.STANDARD, PushChoice.current("google", false, false))
    }

    @Test
    fun storedChoicePersists() {
        assertEquals(PushMode.PRIVATE, PushChoice.current("private", false, false))
        assertEquals(PushMode.STANDARD, PushChoice.current("standard", true, true))
        assertEquals(PushMode.PRIVATE, PushChoice.current(PushMode.PRIVATE.wire, false, false))
    }

    @Test
    fun existingUnifiedPushUsersStayPrivate() {
        // Installed before the choice existed, with an endpoint from ntfy: never moved to Google.
        assertEquals(PushMode.PRIVATE, PushChoice.current(null, legacyEndpoint = true, legacyFromApp = true))
    }

    @Test
    fun wireNamesAndInstances() {
        assertEquals(PushMode.STANDARD, PushMode.parse("standard"))
        assertEquals(PushMode.PRIVATE, PushMode.parse("private"))
        assertNull(PushMode.parse(null))
        assertNull(PushMode.parse("STANDARD"))
        // Private keeps the connector's default instance that existing installs use.
        assertEquals("default", PushMode.PRIVATE.instance)
        assertTrue(PushMode.STANDARD.instance != PushMode.PRIVATE.instance)
    }

    @Test
    fun standardUsesTheEmbeddedDistributorOnly() {
        assertEquals(PushChoice.Pick.Use(own), PushChoice.distributorFor(PushMode.STANDARD, env()))
        // Even with a UnifiedPush app installed, saved, and configured.
        assertEquals(
            PushChoice.Pick.Use(own),
            PushChoice.distributorFor(PushMode.STANDARD, env(dists = listOf(ntfy, own), saved = ntfy, configured = ntfy)),
        )
    }

    @Test
    fun standardUnavailableWithoutPlayServicesOrFcm() {
        val unavailable = PushChoice.Pick.Unavailable(PushChoice.ERR_STANDARD_UNAVAILABLE)
        assertEquals(unavailable, PushChoice.distributorFor(PushMode.STANDARD, env(play = false)))
        assertEquals(unavailable, PushChoice.distributorFor(PushMode.STANDARD, env(fcm = false, dists = listOf(ntfy))))
        assertEquals(unavailable, PushChoice.distributorFor(PushMode.STANDARD, env(dists = emptyList())))
        // No silent move to a UnifiedPush app.
        assertEquals(unavailable, PushChoice.distributorFor(PushMode.STANDARD, env(play = false, dists = listOf(ntfy, own))))

        val s = PushChoice.state(PushMode.STANDARD, env(play = false, dists = listOf(ntfy, own)), PushChoice.ERR_STANDARD_UNAVAILABLE)
        assertFalse(s.canStandard)
        assertTrue(s.canPrivate) // offered instead
        assertEquals(PushMode.STANDARD, s.mode) // but not chosen for the user
    }

    @Test
    fun privateNeverUsesTheEmbeddedDistributor() {
        assertEquals(
            PushChoice.Pick.Unavailable(PushChoice.ERR_NO_DISTRIBUTOR),
            PushChoice.distributorFor(PushMode.PRIVATE, env()),
        )
        // Saved or configured as the embedded one: still not used.
        assertEquals(
            PushChoice.Pick.Unavailable(PushChoice.ERR_NO_DISTRIBUTOR),
            PushChoice.distributorFor(PushMode.PRIVATE, env(saved = own, configured = own)),
        )
        assertEquals(PushChoice.Pick.Use(ntfy), PushChoice.distributorFor(PushMode.PRIVATE, env(dists = listOf(own, ntfy), saved = own)))
    }

    @Test
    fun privatePicksADistributorApp() {
        val both = listOf(own, ntfy, other)
        assertEquals(PushChoice.Pick.Use(ntfy), PushChoice.distributorFor(PushMode.PRIVATE, env(dists = listOf(ntfy))))
        assertEquals(PushChoice.Pick.Use(other), PushChoice.distributorFor(PushMode.PRIVATE, env(dists = both, configured = other)))
        assertEquals(PushChoice.Pick.Use(ntfy), PushChoice.distributorFor(PushMode.PRIVATE, env(dists = both, saved = ntfy)))
        // The configured one wins over the saved one, but only if installed.
        assertEquals(PushChoice.Pick.Use(other), PushChoice.distributorFor(PushMode.PRIVATE, env(dists = both, saved = ntfy, configured = other)))
        assertEquals(PushChoice.Pick.Use(ntfy), PushChoice.distributorFor(PushMode.PRIVATE, env(dists = both, saved = ntfy, configured = "gone")))
        assertEquals(PushChoice.Pick.Ask(listOf(ntfy, other)), PushChoice.distributorFor(PushMode.PRIVATE, env(dists = both)))
        // Works without Play services or the FCM build.
        assertEquals(PushChoice.Pick.Use(ntfy), PushChoice.distributorFor(PushMode.PRIVATE, env(fcm = false, play = false, dists = listOf(ntfy))))
    }

    @Test
    fun pickedDistributorMustBeAnApp() {
        val e = env(dists = listOf(own, ntfy, other))
        assertTrue(PushChoice.acceptsPicked(PushMode.PRIVATE, ntfy, e))
        assertFalse(PushChoice.acceptsPicked(PushMode.PRIVATE, own, e))
        assertFalse(PushChoice.acceptsPicked(PushMode.PRIVATE, "gone", e))
        assertFalse(PushChoice.acceptsPicked(PushMode.STANDARD, ntfy, e))
    }

    @Test
    fun staleInstanceEventsAreIgnored() {
        assertTrue(PushChoice.accepts(PushMode.STANDARD, "fcm"))
        assertFalse(PushChoice.accepts(PushMode.STANDARD, "default"))
        assertTrue(PushChoice.accepts(PushMode.PRIVATE, "default"))
        assertFalse(PushChoice.accepts(PushMode.PRIVATE, "fcm"))
        // A failure before any registration names no instance.
        assertTrue(PushChoice.accepts(PushMode.PRIVATE, null))
    }

    @Test
    fun endpointOnlyServesTheModeItWasMadeFor() {
        assertTrue(PushChoice.endpointUsable(PushMode.STANDARD, PushMode.STANDARD, own, own))
        assertTrue(PushChoice.endpointUsable(PushMode.PRIVATE, PushMode.PRIVATE, ntfy, own))
        assertFalse(PushChoice.endpointUsable(PushMode.PRIVATE, PushMode.STANDARD, ntfy, own))
        assertFalse(PushChoice.endpointUsable(PushMode.STANDARD, PushMode.PRIVATE, own, own))
        assertFalse(PushChoice.endpointUsable(PushMode.STANDARD, null, own, own))
        // Distributor gone, or the wrong kind acknowledged.
        assertFalse(PushChoice.endpointUsable(PushMode.PRIVATE, PushMode.PRIVATE, null, own))
        assertFalse(PushChoice.endpointUsable(PushMode.PRIVATE, PushMode.PRIVATE, own, own))
        assertFalse(PushChoice.endpointUsable(PushMode.STANDARD, PushMode.STANDARD, ntfy, own))
    }

    @Test
    fun switchingUnregistersTheOldInstance() {
        assertEquals(PushChoice.Switch(listOf("fcm"), true), PushChoice.switch(PushMode.STANDARD, PushMode.PRIVATE))
        assertEquals(PushChoice.Switch(listOf("default"), true), PushChoice.switch(PushMode.PRIVATE, PushMode.STANDARD))
        assertEquals(PushChoice.Switch(emptyList(), false), PushChoice.switch(PushMode.PRIVATE, PushMode.PRIVATE))
    }

    @Test
    fun stateForThePage() {
        val s = PushChoice.state(PushMode.PRIVATE, env(dists = listOf(own, ntfy)), null)
        assertEquals(PushChoice.State(PushMode.PRIVATE, canStandard = true, canPrivate = true, error = null), s)
        val none = PushChoice.state(PushMode.PRIVATE, env(fcm = false, dists = emptyList()), PushChoice.ERR_NO_DISTRIBUTOR)
        assertEquals(PushChoice.State(PushMode.PRIVATE, canStandard = false, canPrivate = false, error = "no-distributor"), none)
    }
}
