package io.mrta.simulator;

import static org.assertj.core.api.Assertions.assertThat;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import java.util.stream.Stream;
import org.junit.jupiter.api.Test;

/**
 * No {@code synchronized} method or block in application code, unless marked as never blocking.
 *
 * <p>Requests run on virtual threads. On Java 21 (CI and the production image) a virtual thread that blocks inside a
 * synchronized method or block, for instance waiting for a transaction slot or for JDBC, pins its carrier thread, and
 * there are only as many carriers as CPUs. A few such waiters stalled every request until the transaction-slot timeout
 * and turned simulated sign-ins and reads into HTTP 500s (ConcurrentTraineesIT on a 4-CPU runner). Use
 * {@link java.util.concurrent.locks.ReentrantLock} instead.
 *
 * <p>A short section that never blocks (no I/O, database, lock or sleep inside) can't pin anything for long; it may stay
 * synchronized with a reason on the same line: {@code synchronized (x) { // pinning-safe: only updates a counter}.
 *
 * <p>A source check rather than an ArchUnit rule: ArchUnit sees synchronized methods but not synchronized blocks. The
 * keyword is found in code only: comments, string and character literals and text blocks are skipped, and identifiers
 * such as {@code Collections.synchronizedList} are not the keyword.
 */
class NoCarrierPinningTest {

    private static final Path SOURCES = Path.of("src", "main", "java");
    private static final Pattern KEYWORD = Pattern.compile("\\bsynchronized\\b");
    private static final Pattern EXEMPT = Pattern.compile("//\\s*pinning-safe:\\s*\\S");

    @Test
    void applicationCodeHasNoBlockingSynchronized() throws IOException {
        assertThat(SOURCES).as("run from the backend module").isDirectory();
        List<String> found = new ArrayList<>();
        int files = 0;
        try (Stream<Path> walk = Files.walk(SOURCES)) {
            for (Path file : walk.filter(f -> f.toString().endsWith(".java")).toList()) {
                files++;
                for (int line : violations(Files.readString(file))) found.add(SOURCES.relativize(file) + ":" + line);
            }
        }
        assertThat(files).as("application sources scanned").isGreaterThan(100);
        assertThat(found).as("synchronized pins virtual threads' carriers on Java 21: use ReentrantLock (or mark a section that"
                + " never blocks with // pinning-safe: <reason>)").isEmpty();
    }

    @Test
    void scannerFindsSynchronizedMethodsAndBlocksInCodeOnly() {
        assertThat(violations("""
                class A {
                    public synchronized void m() {}
                    void n() { synchronized (this) { work(); } }
                    static synchronized int o() { return 1; }
                }
                """)).containsExactly(2, 3, 4);
        assertThat(violations("""
                class B {
                    // synchronized in a line comment
                    /* synchronized in a block comment */ int x = 1;
                    /**
                     * synchronized in Javadoc
                     */
                    String s = "synchronized in a string";
                    String t = \"""
                        synchronized in a text block
                        \""";
                    char c = '"'; String u = "still a string: synchronized";
                    List<String> l = Collections.synchronizedList(new ArrayList<>());
                    int synchronizedCount = 0;
                }
                """)).isEmpty();
        assertThat(violations("""
                class C {
                    void m() { synchronized (this) { count++; } // pinning-safe: only increments a counter
                    }
                    void n() { synchronized (this) { count++; } // pinning-safe:
                    }
                }
                """)).as("an exemption needs a reason").containsExactly(4);
    }

    /** 1-based line numbers where the keyword appears in code, without a pinning-safe reason on that line. */
    static List<Integer> violations(String source) {
        String code = codeOnly(source);
        String[] originalLines = source.split("\n", -1);
        List<Integer> lines = new ArrayList<>();
        Matcher m = KEYWORD.matcher(code);
        while (m.find()) {
            int line = 1;
            for (int i = 0; i < m.start(); i++) if (code.charAt(i) == '\n') line++;
            if (!EXEMPT.matcher(originalLines[line - 1]).find() && !lines.contains(line)) lines.add(line);
        }
        return lines;
    }

    /** The source with comments and literals blanked out (newlines kept, so line numbers still match). */
    static String codeOnly(String s) {
        StringBuilder out = new StringBuilder(s.length());
        int i = 0;
        while (i < s.length()) {
            char c = s.charAt(i);
            if (s.startsWith("//", i)) {
                while (i < s.length() && s.charAt(i) != '\n') i = blank(out, s, i);
            } else if (s.startsWith("/*", i)) {
                int end = s.indexOf("*/", i + 2);
                end = end < 0 ? s.length() : end + 2;
                while (i < end) i = blank(out, s, i);
            } else if (s.startsWith("\"\"\"", i)) {
                int end = s.indexOf("\"\"\"", i + 3);
                while (end > 0 && s.charAt(end - 1) == '\\') end = s.indexOf("\"\"\"", end + 1);
                end = end < 0 ? s.length() : end + 3;
                while (i < end) i = blank(out, s, i);
            } else if (c == '"' || c == '\'') {
                i = blank(out, s, i);
                while (i < s.length() && s.charAt(i) != c && s.charAt(i) != '\n') {
                    if (s.charAt(i) == '\\' && i + 1 < s.length()) i = blank(out, s, i);
                    i = blank(out, s, i);
                }
                if (i < s.length() && s.charAt(i) == c) i = blank(out, s, i);
            } else {
                out.append(c);
                i++;
            }
        }
        return out.toString();
    }

    private static int blank(StringBuilder out, String s, int i) {
        out.append(s.charAt(i) == '\n' ? '\n' : ' ');
        return i + 1;
    }
}
