package io.mrta.simulator.terminal;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

import io.mrta.simulator.common.text.LegacyFormat;
import java.time.Instant;
import java.time.ZoneId;
import java.time.ZoneOffset;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

/** The command-line parsing and JavaScript formatting the terminal port depends on (commandService.ts semantics). */
class TerminalParsingTest {

    private ZoneId previous;

    @BeforeEach
    void utc() {
        previous = LegacyFormat.zone();
        LegacyFormat.setZone(ZoneOffset.UTC);
    }

    @AfterEach
    void restore() {
        LegacyFormat.setZone(previous);
    }

    @Test
    void tokenizeKeepsQuotedStringsTogether() {
        assertEquals(List.of("reg", "query", "HKLM\\SOFTWARE\\My Key", "/v", "Start"), Js.tokenize("reg query \"HKLM\\SOFTWARE\\My Key\" /v Start"));
        assertEquals(List.of("Get-ADGroup", "Domain Admins", ""), Js.tokenize("Get-ADGroup 'Domain Admins' \"\""));
    }

    @Test
    void flagsTakeTheNextTokenUnlessItIsAnotherFlag() {
        Map<String, String> f = CommandService.parseFlags(List.of("/Online", "/Cleanup-Image", "/RestoreHealth", "-Name", "Spooler", "-Force", "-Path", ""));
        assertEquals("true", f.get("online"));
        assertEquals("true", f.get("cleanup-image"));
        assertEquals("true", f.get("restorehealth"));
        assertEquals("Spooler", f.get("name"));
        assertEquals("true", f.get("force"));
        assertEquals("true", f.get("path"), "an empty value is falsy, so the flag is a switch");
        // A path like C:\x is not a /switch, so it is a value.
        assertEquals("C:\\x", CommandService.parseFlags(List.of("/remove-device", "C:\\x")).get("remove-device"));
    }

    @Test
    void numbersFollowJavaScriptNumber() {
        assertEquals(26, Js.number("26"));
        assertEquals(26, Js.number("0x1a"));
        assertEquals(0, Js.number("  "));
        assertTrue(Double.isNaN(Js.number("abc")));
        assertEquals("1a", Js.hex(26));
        assertEquals("-1a", Js.hex(-26));
        assertEquals("NaN", Js.hex(Double.NaN));
        assertEquals("1,048,576", Js.grouped(1024 * 1024));
    }

    @Test
    void datesFollowV8Parsing() {
        assertEquals(Instant.parse("2030-06-30T00:00:00Z"), Js.parseDate("2030-06-30"), "ISO date-only is UTC");
        assertEquals(Instant.parse("2030-07-01T17:30:00Z"), Js.parseDate("2030-07-01T17:30:00"), "ISO date-time without an offset is local");
        assertEquals(Instant.parse("2030-07-01T15:30:00Z"), Js.parseDate("2030-07-01T17:30:00+02:00"));
        assertEquals(Instant.parse("2030-06-30T13:05:00Z"), Js.parseDate("6/30/2030 1:05 PM"));
        assertEquals(Instant.parse("2030-06-30T00:00:00Z"), Js.parseDate("June 30, 2030"));
        assertNull(Js.parseDate("nonsense"));
        assertNull(Js.parseDate("2030-02-30"));
    }

    @Test
    void hour12FalseShowsMidnightAs24() {
        assertEquals("6/30/2030, 24:05:09", Js.localeString24(Instant.parse("2030-06-30T00:05:09Z")));
        assertEquals("6/30/2030, 13:00:00", Js.localeString24(Instant.parse("2030-06-30T13:00:00Z")));
    }
}
