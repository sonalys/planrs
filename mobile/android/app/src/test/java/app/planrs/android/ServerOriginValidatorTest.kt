package app.planrs.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ServerOriginValidatorTest {
    @Test
    fun normalizesValidHttpsOrigins() {
        assertEquals("https://notes.example.com", ServerOriginStore.normalizeHttpsOrigin("https://NOTES.EXAMPLE.COM/"))
        assertEquals("https://notes.example.com", ServerOriginStore.normalizeHttpsOrigin("notes.example.com"))
        assertEquals("https://notes.example.com", ServerOriginStore.normalizeHttpsOrigin("https://notes.example.com:443"))
        assertEquals("https://notes.example.com:8443", ServerOriginStore.normalizeHttpsOrigin("https://notes.example.com:8443/"))
    }

    @Test
    fun rejectsHttpPathsQueriesAndUserInfo() {
        assertNull(ServerOriginStore.normalizeHttpsOrigin("http://notes.example.com"))
        assertNull(ServerOriginStore.normalizeHttpsOrigin("https://notes.example.com/subpath"))
        assertNull(ServerOriginStore.normalizeHttpsOrigin("https://notes.example.com?foo=bar"))
        assertNull(ServerOriginStore.normalizeHttpsOrigin("https://user:pass@notes.example.com"))
        assertNull(ServerOriginStore.normalizeHttpsOrigin(""))
    }

    @Test
    fun enforcesStrictOriginEquality() {
        assertTrue(ServerOriginStore.isSameOrigin("https://notes.example.com/#/p/123", "https://notes.example.com"))
        assertTrue(ServerOriginStore.isSameOrigin("https://notes.example.com/#/search?q=hello world [1]", "https://notes.example.com"))
        assertTrue(ServerOriginStore.isSameOrigin("https://notes.example.com:8443/path#café", "https://notes.example.com:8443"))
        assertFalse(ServerOriginStore.isSameOrigin("https://evil.example.com/#/p/123", "https://notes.example.com"))
        assertFalse(ServerOriginStore.isSameOrigin("http://notes.example.com/#/p/123", "https://notes.example.com"))
    }
}
