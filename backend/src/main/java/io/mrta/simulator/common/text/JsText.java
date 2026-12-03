package io.mrta.simulator.common.text;

import com.ibm.icu.text.Collator;
import com.ibm.icu.util.ULocale;
import java.util.Comparator;

/** JavaScript string semantics the legacy code relied on. */
public final class JsText {

    private JsText() {
    }

    private static final ThreadLocal<Collator> COLLATOR = ThreadLocal.withInitial(() -> Collator.getInstance(ULocale.forLanguageTag("en-US")));

    /** {@code a.localeCompare(b)} under Node's default en-US ICU collation. */
    public static int localeCompare(String a, String b) {
        return COLLATOR.get().compare(a, b);
    }

    public static final Comparator<String> LOCALE = JsText::localeCompare;

    /** {@code String(x)} for a JS number: integers without ".0", plain decimals, exponents outside 1e-7..1e21. */
    public static String number(double v) {
        if (Double.isNaN(v)) return "NaN";
        if (Double.isInfinite(v)) return v > 0 ? "Infinity" : "-Infinity";
        if (v == 0) return "0";
        double a = Math.abs(v);
        if (v == Math.rint(v) && a < 1e21) return String.valueOf((long) v);
        if (a >= 1e-7 && a < 1e21) return new java.math.BigDecimal(Double.toString(v)).stripTrailingZeros().toPlainString();
        String s = Double.toString(v).replace("E", "e");
        return s.replace(".0e", "e").replaceFirst("e(\\d)", "e+$1");
    }
}
