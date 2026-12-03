package io.mrta.simulator.common.text;

import java.time.Instant;
import java.time.ZoneId;
import java.time.format.DateTimeFormatter;
import java.util.Locale;

/**
 * Text the legacy server produced with JavaScript's locale formatting (Node, en-US), e.g.
 * {@code date.toLocaleDateString()} → "11/30/2026". The legacy server used its own time zone;
 * here it is {@code mrta.display-time-zone} (MRTA_DISPLAY_TIME_ZONE, default UTC).
 */
public final class LegacyFormat {

    private static volatile ZoneId zone = ZoneId.of("UTC");
    private static final DateTimeFormatter DATE = DateTimeFormatter.ofPattern("M/d/yyyy", Locale.US);
    private static final DateTimeFormatter TIME = DateTimeFormatter.ofPattern("h:mm:ss a", Locale.US);

    private LegacyFormat() {
    }

    public static void setZone(ZoneId z) {
        zone = z;
    }

    public static ZoneId zone() {
        return zone;
    }

    /** Date.prototype.toLocaleDateString() in en-US. */
    public static String localeDate(Instant t) {
        return DATE.format(t.atZone(zone));
    }

    /** Date.prototype.toLocaleTimeString() in en-US (the legacy Node runtime uses a plain space before AM/PM). */
    public static String localeTime(Instant t) {
        return TIME.format(t.atZone(zone));
    }

    /** Date.prototype.toLocaleString() in en-US: "11/30/2026, 4:56:34 PM". */
    public static String localeString(Instant t) {
        return localeDate(t) + ", " + localeTime(t);
    }

    /** String(n) for a JavaScript number: integers without a fraction, otherwise the shortest round-trip digits. */
    public static String jsNumber(double v) {
        if (Double.isNaN(v)) return "NaN";
        if (Double.isInfinite(v)) return v > 0 ? "Infinity" : "-Infinity";
        if (v == Math.rint(v) && Math.abs(v) < 1e21) return Long.toString((long) v);
        String s = Double.toString(v);
        return s.contains("E") ? new java.math.BigDecimal(s).toPlainString() : s;
    }

    /** Number.prototype.toFixed(digits) for ordinary magnitudes. */
    public static String toFixed(double v, int digits) {
        return new java.math.BigDecimal(v).setScale(digits, java.math.RoundingMode.HALF_UP).toPlainString();
    }

    @org.springframework.context.annotation.Configuration
    static class Config {
        Config(@org.springframework.beans.factory.annotation.Value("${mrta.display-time-zone:UTC}") String tz) {
            setZone(ZoneId.of(tz));
        }
    }
}
