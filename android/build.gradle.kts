// Versions are pinned (no dynamic "+" versions) so a debug build resolves
// the same dependency graph on every host.
plugins {
    id("com.android.application") version "8.13.2" apply false
    id("org.jetbrains.kotlin.android") version "2.2.21" apply false
}
