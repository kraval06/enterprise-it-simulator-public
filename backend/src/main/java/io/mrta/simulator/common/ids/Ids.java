package io.mrta.simulator.common.ids;

import java.lang.management.ManagementFactory;
import java.security.SecureRandom;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * Ids in the legacy format: Prisma's {@code cuid()} (cuid v1), 25 characters:
 * {@code c} + timestamp (base 36, 8) + counter (4) + fingerprint (4) + random (8).
 *
 * <p>The layout matters beyond looks: it starts with the creation time, so ids sort in
 * creation order. Legacy queries without an ORDER BY returned rows in SQLite insertion
 * order; the ported queries order by id to give the same lists.
 */
public final class Ids {

    private static final SecureRandom RANDOM = new SecureRandom();
    private static final int BLOCK = 4;
    private static final int BASE = 36;
    private static final int DISCRETE = (int) Math.pow(BASE, BLOCK);
    private static final AtomicInteger COUNTER = new AtomicInteger(RANDOM.nextInt(DISCRETE));
    private static final String FINGERPRINT = fingerprint();

    private Ids() {
    }

    public static String newId() {
        return "c" + Long.toString(System.currentTimeMillis(), BASE)
                + pad(Integer.toString(Math.floorMod(COUNTER.getAndIncrement(), DISCRETE), BASE))
                + FINGERPRINT
                + pad(Integer.toString(RANDOM.nextInt(DISCRETE), BASE)) + pad(Integer.toString(RANDOM.nextInt(DISCRETE), BASE));
    }

    private static String pad(String s) {
        String t = "0000" + s;
        return t.substring(t.length() - BLOCK);
    }

    private static String fingerprint() {
        String name = ManagementFactory.getRuntimeMXBean().getName(); // "pid@host"
        long pid = ProcessHandle.current().pid();
        int hostSum = name.length() + BASE;
        for (char ch : name.toCharArray()) {
            hostSum += ch;
        }
        String p = pad(Long.toString(pid, BASE)).substring(2);
        String h = pad(Integer.toString(hostSum, BASE)).substring(2);
        return p + h;
    }
}
