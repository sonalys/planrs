package app.planrs.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class MainActivityInsetsTest {
    @Test
    fun disablesCapacitorBuiltInSystemBarsPlugin() {
        val plugins = MainActivity.buildPluginsConfiguration()
        assertTrue(plugins.has("SystemBars"))
        assertTrue(plugins.getJSONObject("SystemBars").getBoolean("disabled"))
    }

    @Test
    fun appliesFullEdgeToEdgeAndImeInsetsOnceWhenRootMatchesDecor() {
        val closedKeyboard = MainActivity.computeContentPadding(
            insetLeft = 0,
            insetTop = 73,
            insetRight = 0,
            insetBottom = 146,
            decorWidth = 1080,
            decorHeight = 2340,
            rootLeft = 0,
            rootTop = 0,
            rootWidth = 1080,
            rootHeight = 2340
        )
        assertEquals(MainActivity.InsetPadding(0, 73, 0, 146), closedKeyboard)

        val openKeyboard = MainActivity.computeContentPadding(
            insetLeft = 0,
            insetTop = 73,
            insetRight = 0,
            insetBottom = 1081,
            decorWidth = 1080,
            decorHeight = 2340,
            rootLeft = 0,
            rootTop = 0,
            rootWidth = 1080,
            rootHeight = 2340
        )
        assertEquals(MainActivity.InsetPadding(0, 73, 0, 1081), openKeyboard)
    }

    @Test
    fun neverDoubleAppliesImeWhenAncestorAlreadyShrunkRoot() {
        val padded = MainActivity.computeContentPadding(
            insetLeft = 0,
            insetTop = 73,
            insetRight = 0,
            insetBottom = 1081,
            decorWidth = 1080,
            decorHeight = 2340,
            rootLeft = 0,
            rootTop = 0,
            rootWidth = 1080,
            rootHeight = 1259
        )
        assertEquals(MainActivity.InsetPadding(0, 73, 0, 0), padded)
    }

    @Test
    fun accountsForAllEdgesAndPreLayoutZeroBounds() {
        val preLayout = MainActivity.computeContentPadding(
            insetLeft = 0,
            insetTop = 73,
            insetRight = 0,
            insetBottom = 146,
            decorWidth = 0,
            decorHeight = 0,
            rootLeft = 0,
            rootTop = 0,
            rootWidth = 0,
            rootHeight = 0
        )
        assertEquals(MainActivity.InsetPadding(0, 73, 0, 146), preLayout)

        val landscape = MainActivity.computeContentPadding(
            insetLeft = 80,
            insetTop = 0,
            insetRight = 120,
            insetBottom = 40,
            decorWidth = 2340,
            decorHeight = 1080,
            rootLeft = 20,
            rootTop = 0,
            rootWidth = 2280,
            rootHeight = 1080
        )
        assertEquals(MainActivity.InsetPadding(60, 0, 80, 40), landscape)
    }
}
