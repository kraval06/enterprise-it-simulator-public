package io.mrta.simulator.snapshots;

import java.io.BufferedReader;
import java.io.BufferedWriter;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.io.OutputStreamWriter;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.MessageDigest;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.zip.GZIPInputStream;
import java.util.zip.GZIPOutputStream;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;
import tools.jackson.databind.node.ObjectNode;

/**
 * The snapshot file format, version 1: gzip of JSON lines.
 * <pre>
 *   {"format":"mrta-snapshot","formatVersion":1,"schemaVersion":"5","environmentKind":"TRAINEE"}   header
 *   {"t":"employee","r":{...row without environment_id...}}                                         one per row
 *   {"end":true,"counts":{"employee":120,...},"rows":5022}                                          trailer
 * </pre>
 * The trailer makes truncation detectable; the SHA-256 of the whole file is kept in the
 * database and checked before a restore.
 */
final class SnapshotArchive {

    static final int FORMAT_VERSION = 1;
    static final JsonMapper JSON = JsonMapper.builder().build();

    private SnapshotArchive() {
    }

    static String sha256(Path file) throws IOException {
        try (InputStream in = Files.newInputStream(file)) {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            byte[] buf = new byte[1 << 16];
            for (int n; (n = in.read(buf)) > 0;) {
                md.update(buf, 0, n);
            }
            return HexFormat.of().formatHex(md.digest());
        } catch (java.security.NoSuchAlgorithmException e) {
            throw new IllegalStateException(e);
        }
    }

    static final class Writer implements AutoCloseable {
        private final BufferedWriter out;
        private final Map<String, Long> counts = new LinkedHashMap<>();
        private long rows;
        private boolean closed;

        Writer(OutputStream raw, String schemaVersion, String kind) throws IOException {
            this.out = new BufferedWriter(new OutputStreamWriter(new GZIPOutputStream(raw, 1 << 16), StandardCharsets.UTF_8));
            ObjectNode h = JSON.createObjectNode().put("format", "mrta-snapshot").put("formatVersion", FORMAT_VERSION)
                    .put("schemaVersion", schemaVersion).put("environmentKind", kind);
            line(h.toString());
        }

        /** {@code rowJson} is the row as Postgres row_to_json text, environment_id removed. */
        void row(String table, String rowJson) throws IOException {
            out.write("{\"t\":");
            out.write(JSON.writeValueAsString(table));
            out.write(",\"r\":");
            out.write(rowJson);
            out.write("}\n");
            counts.merge(table, 1L, Long::sum);
            rows++;
        }

        long rows() {
            return rows;
        }

        private void line(String s) throws IOException {
            out.write(s);
            out.write('\n');
        }

        @Override
        public void close() throws IOException {
            if (closed) {
                return;
            }
            closed = true;
            ObjectNode t = JSON.createObjectNode().put("end", true).put("rows", rows);
            ObjectNode c = t.putObject("counts");
            counts.forEach(c::put);
            line(t.toString());
            out.close();
        }
    }

    record Header(String schemaVersion, String environmentKind) {
    }

    /** Streams every row to {@code onRow(table, rowNode)}; verifies header, trailer and counts. */
    static Header read(InputStream raw, RowConsumer onRow) throws IOException {
        try (BufferedReader in = new BufferedReader(new InputStreamReader(new GZIPInputStream(raw, 1 << 16), StandardCharsets.UTF_8))) {
            JsonNode h = JSON.readTree(in.readLine());
            if (h == null || !"mrta-snapshot".equals(h.path("format").asString()) || h.path("formatVersion").asInt() != FORMAT_VERSION) {
                throw new IOException("Not a version " + FORMAT_VERSION + " snapshot");
            }
            Map<String, Long> counts = new LinkedHashMap<>();
            long rows = 0;
            for (String line; (line = in.readLine()) != null;) {
                JsonNode n = JSON.readTree(line);
                if (n.has("end")) {
                    if (n.path("rows").asLong() != rows || in.readLine() != null) {
                        throw new IOException("Snapshot trailer doesn't match its contents");
                    }
                    for (var e : n.path("counts").properties()) {
                        if (counts.getOrDefault(e.getKey(), 0L) != e.getValue().asLong()) {
                            throw new IOException("Snapshot count mismatch for " + e.getKey());
                        }
                    }
                    return new Header(h.path("schemaVersion").asString(), h.path("environmentKind").asString());
                }
                String table = n.path("t").asString();
                onRow.accept(table, (ObjectNode) n.path("r"));
                counts.merge(table, 1L, Long::sum);
                rows++;
            }
            throw new IOException("Snapshot is truncated (no trailer)");
        }
    }

    @FunctionalInterface
    interface RowConsumer {
        void accept(String table, ObjectNode row) throws IOException;
    }
}
