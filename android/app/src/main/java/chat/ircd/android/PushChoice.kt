package chat.ircd.android

/**
 * How notifications reach this device (decided in Doc #2144):
 *
 * - [STANDARD] (the default): Google push. The embedded FCM distributor
 *   bundled in the app (`orgChat.fcm`, on by default) turns the sidecar's
 *   VAPID Web Push to `fcm.googleapis.com` into UnifiedPush events. It is
 *   used even when a UnifiedPush app is installed. Needs Google Play
 *   services.
 * - [PRIVATE] (opt-in): UnifiedPush through a distributor app the user
 *   installs (ntfy and others). Never the embedded distributor.
 *
 * Each mode registers under its own UnifiedPush instance name, so a late
 * answer for the other mode's registration (the embedded distributor
 * answers UNREGISTER asynchronously) can never replace the current one.
 * [PRIVATE] keeps the connector's default instance, which installs from
 * before this choice already use.
 */
enum class PushMode(val wire: String, val instance: String) {
    STANDARD("standard", "fcm"),
    PRIVATE("private", "default"),
    ;

    companion object {
        /** The mode for a stored or page-sent name, or null. */
        fun parse(s: String?): PushMode? = entries.firstOrNull { it.wire == s }
    }
}

/**
 * The delivery choice as plain logic: no android.* types, so it is unit
 * tested. [PushBridge] feeds it what Android reports.
 */
object PushChoice {
    /** The default for a new install. */
    val DEFAULT = PushMode.STANDARD

    /** Google Play services, needed for Standard (declared in the manifest's `<queries>`). */
    const val GMS_PACKAGE = "com.google.android.gms"

    /** Errors reported to the page (`delivery` op); the page words them. */
    const val ERR_NO_DISTRIBUTOR = "no-distributor"
    const val ERR_STANDARD_UNAVAILABLE = "standard-unavailable"

    /**
     * The mode to use. A stored choice wins. Without one, an install that
     * already has an endpoint from a UnifiedPush app (it picked a
     * distributor before Standard existed) stays [PushMode.PRIVATE]: it is
     * never moved to Google without asking. Everything else gets [DEFAULT].
     */
    fun current(stored: String?, legacyEndpoint: Boolean, legacyFromApp: Boolean): PushMode {
        PushMode.parse(stored)?.let { return it }
        return if (legacyEndpoint && legacyFromApp) PushMode.PRIVATE else DEFAULT
    }

    /** What Android reports, for [distributorFor] and [state]. */
    data class Env(
        /** The app was built with the embedded FCM distributor (`orgChat.fcm`). */
        val fcmBuilt: Boolean,
        /** Google Play services is installed and enabled. */
        val playServices: Boolean,
        /** This app's package (the embedded distributor answers as it). */
        val ownPackage: String,
        /** UnifiedPush.getDistributors(): every distributor, the embedded one included. */
        val distributors: List<String>,
        /** The distributor the connector has saved, if any. */
        val saved: String? = null,
        /** The operator's preferred distributor (runtime config), if any. */
        val configured: String? = null,
    ) {
        /** Distributor apps other than this one. */
        val external: List<String> get() = distributors.filter { it != ownPackage }

        /** Standard can be used: built in, Play services present, and the distributor registered. */
        val standardAvailable: Boolean get() = fcmBuilt && playServices && ownPackage in distributors
    }

    sealed class Pick {
        /** Save (if needed) and register with this distributor. */
        data class Use(val distributor: String) : Pick()

        /** Several distributor apps and no preference: the user picks one of [choices]. */
        data class Ask(val choices: List<String>) : Pick()

        /** Nothing to register with; [reason] is an ERR_ constant. Never falls back to the other mode. */
        data class Unavailable(val reason: String) : Pick()
    }

    /** The distributor for [mode]. Standard is only the embedded one; Private never is. */
    fun distributorFor(mode: PushMode, env: Env): Pick = when (mode) {
        PushMode.STANDARD ->
            if (env.standardAvailable) Pick.Use(env.ownPackage) else Pick.Unavailable(ERR_STANDARD_UNAVAILABLE)
        PushMode.PRIVATE -> {
            val ext = env.external
            when {
                ext.isEmpty() -> Pick.Unavailable(ERR_NO_DISTRIBUTOR)
                env.configured != null && env.configured in ext -> Pick.Use(env.configured)
                env.saved != null && env.saved in ext -> Pick.Use(env.saved)
                ext.size == 1 -> Pick.Use(ext[0])
                else -> Pick.Ask(ext)
            }
        }
    }

    /** A distributor the user picked from [Pick.Ask] is acceptable for [mode]. */
    fun acceptsPicked(mode: PushMode, picked: String, env: Env): Boolean =
        mode == PushMode.PRIVATE && picked in env.external

    /** Whether a UnifiedPush event for [instance] belongs to the current [mode]. */
    fun accepts(mode: PushMode, instance: String?): Boolean = instance == null || instance == mode.instance

    /**
     * Whether an endpoint registered for [endpointMode] may be handed to the
     * page in [mode]: the same mode, and the connector still has an
     * acknowledged distributor of the right kind ([ack]).
     */
    fun endpointUsable(mode: PushMode, endpointMode: PushMode?, ack: String?, ownPackage: String): Boolean {
        if (endpointMode != mode || ack == null) return false
        return if (mode == PushMode.STANDARD) ack == ownPackage else ack != ownPackage
    }

    /**
     * Switching from [from] to [to]: the instances to unregister (the old
     * one; the page has already deleted its endpoint at the sidecar) and
     * whether the stored endpoint must go. Staying on the same mode changes
     * nothing.
     */
    data class Switch(val unregister: List<String>, val clearEndpoint: Boolean)

    fun switch(from: PushMode, to: PushMode): Switch =
        if (from == to) Switch(emptyList(), false) else Switch(listOf(from.instance), true)

    /** The page's view of the choice (the `delivery` op). */
    data class State(val mode: PushMode, val canStandard: Boolean, val canPrivate: Boolean, val error: String?)

    fun state(mode: PushMode, env: Env, error: String?): State =
        State(mode, env.standardAvailable, env.external.isNotEmpty(), error)
}
