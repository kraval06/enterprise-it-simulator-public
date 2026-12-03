package io.mrta.simulator.terminal;

import io.mrta.simulator.common.text.LegacyFormat;
import java.time.Instant;
import java.time.LocalDate;
import java.time.LocalDateTime;
import java.time.OffsetDateTime;
import java.time.ZoneOffset;
import java.time.ZonedDateTime;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** JavaScript string and date behaviour the terminal output depends on. */
final class Js {

    private Js() {
    }

    static String padEnd(String s, int n) {
        return s.length() >= n ? s : s + " ".repeat(n - s.length());
    }

    static String padStart(String s, int n) {
        return s.length() >= n ? s : " ".repeat(n - s.length()) + s;
    }

    /** `${x}` for a possibly-undefined string. */
    static String str(String s) {
        return s == null ? "undefined" : s;
    }

    static String lower(String s) {
        return s.toLowerCase(Locale.ROOT);
    }

    /** Number.prototype.toLocaleString() in en-US for an integer. */
    static String grouped(long n) {
        return String.format(Locale.US, "%,d", n);
    }

    /** Number(s) for a string. */
    static double number(String s) {
        if (s == null) return Double.NaN;
        String t = s.strip();
        if (t.isEmpty()) return 0;
        if (t.matches("[+-]?(\\d+\\.?\\d*|\\.\\d+)([eE][+-]?\\d+)?")) return Double.parseDouble(t);
        if (t.matches("0[xX][0-9a-fA-F]+")) return Long.parseLong(t.substring(2), 16);
        if (t.matches("0[bB][01]+")) return Long.parseLong(t.substring(2), 2);
        if (t.matches("0[oO][0-7]+")) return Long.parseLong(t.substring(2), 8);
        if (t.equals("Infinity") || t.equals("+Infinity")) return Double.POSITIVE_INFINITY;
        if (t.equals("-Infinity")) return Double.NEGATIVE_INFINITY;
        return Double.NaN;
    }

    /** Number(x).toString(16) for the values a registry DWORD holds. */
    static String hex(double v) {
        if (Double.isNaN(v)) return "NaN";
        if (Double.isInfinite(v)) return v > 0 ? "Infinity" : "-Infinity";
        if (v == Math.rint(v) && Math.abs(v) < 9.007199254740992E15) return Long.toString((long) v, 16);
        return LegacyFormat.jsNumber(v);
    }

    /** Date.prototype.toLocaleString("en-US", { hour12: false }): hourCycle h24, so midnight is 24:00:00. */
    static String localeString24(Instant t) {
        ZonedDateTime z = t.atZone(LegacyFormat.zone());
        int h = z.getHour() == 0 ? 24 : z.getHour();
        return z.getMonthValue() + "/" + z.getDayOfMonth() + "/" + z.getYear() + ", " + String.format(Locale.ROOT, "%02d:%02d:%02d", h, z.getMinute(), z.getSecond());
    }

    private static final Pattern ISO_DATE = Pattern.compile("^([+-]\\d{6}|\\d{4})(?:-(\\d{2})(?:-(\\d{2}))?)?$");
    private static final Pattern ISO_DATETIME = Pattern.compile(
            "^(\\d{4})-(\\d{2})-(\\d{2})[T ](\\d{2}):(\\d{2})(?::(\\d{2})(?:\\.(\\d{1,9}))?)?\\s*(Z|[+-]\\d{2}:?\\d{2})?$", Pattern.CASE_INSENSITIVE);
    private static final Pattern US_DATE = Pattern.compile("^(\\d{1,2})/(\\d{1,2})/(\\d{4})(?:[ ,]+(\\d{1,2}):(\\d{2})(?::(\\d{2}))?\\s*([AaPp][Mm])?)?$");
    private static final List<String> MONTHS = List.of("jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec");
    private static final Pattern NAMED_DATE = Pattern.compile("^([A-Za-z]{3,9})\\.?\\s+(\\d{1,2}),?\\s+(\\d{4})$");

    /**
     * new Date(s) for the date spellings people type (V8): ISO date-only is UTC, ISO date-time without an offset and the
     * US / month-name forms are local time. Returns null for an invalid date.
     */
    static Instant parseDate(String s) {
        String t = s.strip();
        try {
            Matcher m = ISO_DATE.matcher(t);
            if (m.matches()) {
                int year = Integer.parseInt(m.group(1));
                int month = m.group(2) != null ? Integer.parseInt(m.group(2)) : 1;
                int day = m.group(3) != null ? Integer.parseInt(m.group(3)) : 1;
                return LocalDate.of(year, month, day).atStartOfDay(ZoneOffset.UTC).toInstant();
            }
            m = ISO_DATETIME.matcher(t);
            if (m.matches()) {
                int nanos = 0;
                if (m.group(7) != null) nanos = Integer.parseInt((m.group(7) + "000000000").substring(0, 9));
                LocalDateTime ldt = LocalDateTime.of(Integer.parseInt(m.group(1)), Integer.parseInt(m.group(2)), Integer.parseInt(m.group(3)), Integer.parseInt(m.group(4)),
                        Integer.parseInt(m.group(5)), m.group(6) != null ? Integer.parseInt(m.group(6)) : 0, nanos);
                String zone = m.group(8);
                if (zone == null) return ldt.atZone(LegacyFormat.zone()).toInstant();
                if (zone.equalsIgnoreCase("Z")) return ldt.toInstant(ZoneOffset.UTC);
                String z = zone.contains(":") ? zone : zone.substring(0, 3) + ":" + zone.substring(3);
                return OffsetDateTime.of(ldt, ZoneOffset.of(z)).toInstant();
            }
            m = US_DATE.matcher(t);
            if (m.matches()) {
                int hour = m.group(4) != null ? Integer.parseInt(m.group(4)) : 0;
                if (m.group(7) != null) {
                    boolean pm = m.group(7).equalsIgnoreCase("pm");
                    if (hour == 12) hour = pm ? 12 : 0;
                    else if (pm) hour += 12;
                }
                LocalDateTime ldt = LocalDateTime.of(Integer.parseInt(m.group(3)), Integer.parseInt(m.group(1)), Integer.parseInt(m.group(2)), hour,
                        m.group(5) != null ? Integer.parseInt(m.group(5)) : 0, m.group(6) != null ? Integer.parseInt(m.group(6)) : 0);
                return ldt.atZone(LegacyFormat.zone()).toInstant();
            }
            m = NAMED_DATE.matcher(t);
            if (m.matches()) {
                int month = MONTHS.indexOf(lower(m.group(1)).substring(0, 3));
                if (month < 0) return null;
                return LocalDate.of(Integer.parseInt(m.group(3)), month + 1, Integer.parseInt(m.group(2))).atStartOfDay(LegacyFormat.zone()).toInstant();
            }
        } catch (RuntimeException e) {
            return null;
        }
        return null;
    }

    /** /"([^"]*)"|'([^']*)'|(\S+)/g tokens. */
    static List<String> tokenize(String input) {
        List<String> tokens = new ArrayList<>();
        Matcher m = Pattern.compile("\"([^\"]*)\"|'([^']*)'|(\\S+)").matcher(input);
        while (m.find()) tokens.add(m.group(1) != null ? m.group(1) : m.group(2) != null ? m.group(2) : m.group(3));
        return tokens;
    }
}
