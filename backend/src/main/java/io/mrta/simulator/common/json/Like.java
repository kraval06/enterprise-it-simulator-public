package io.mrta.simulator.common.json;

/** Prisma {@code contains} on SQLite: a case-insensitive (ASCII) substring match with wildcards escaped. */
public final class Like {

    private Like() {
    }

    /** Pattern for {@code lower(col) LIKE :p ESCAPE '\'}. */
    public static String contains(String q) {
        String escaped = q.toLowerCase(java.util.Locale.ROOT).replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_");
        return "%" + escaped + "%";
    }
}
