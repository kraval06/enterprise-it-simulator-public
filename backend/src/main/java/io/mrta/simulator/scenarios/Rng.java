package io.mrta.simulator.scenarios;

import java.util.ArrayList;
import java.util.Collections;
import java.util.List;

/**
 * Bit-exact port of src/lib/rng.ts (mulberry32): a session started with a known seed generates the same
 * scenario/resource sequence on either backend. Java int arithmetic matches Math.imul and {@code | 0}.
 */
public final class Rng {

    private int a;

    public Rng(long seed) {
        this.a = (int) seed;
    }

    public double next() {
        a = a + 0x6d2b79f5;
        int t = a;
        t = (t ^ (t >>> 15)) * (t | 1);
        t ^= t + (t ^ (t >>> 7)) * (t | 61);
        return Integer.toUnsignedLong(t ^ (t >>> 14)) / 4294967296.0;
    }

    /** Inclusive on both ends. */
    public int intBetween(int min, int max) {
        return min + (int) Math.floor(next() * (max - min + 1));
    }

    public <T> T pick(List<T> items) {
        return items.get((int) Math.floor(next() * items.size()));
    }

    @SafeVarargs
    public final <T> T pickOf(T... items) {
        return pick(List.of(items));
    }

    public <T> List<T> shuffle(List<T> items) {
        List<T> out = new ArrayList<>(items);
        for (int i = out.size() - 1; i > 0; i--) {
            int j = (int) Math.floor(next() * (i + 1));
            Collections.swap(out, i, j);
        }
        return out;
    }

    /** The per-ticket seed for ticket number {@code ordinal} of a session (unsigned 32-bit). */
    public static long seedFor(long sessionSeed, int ordinal) {
        int s = (int) sessionSeed;
        return Integer.toUnsignedLong(((s ^ 0x9e3779b9) * 31) + ((ordinal + 1) * 0x85ebca6b));
    }

    public static long randomSeed() {
        return (long) Math.floor(Math.random() * 2147483648.0);
    }
}
