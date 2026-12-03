package io.mrta.simulator.snapshots;

import io.mrta.simulator.common.api.ApiException;
import io.mrta.simulator.common.tenancy.EnvironmentContext;
import io.mrta.simulator.environments.EnvironmentKind;
import io.mrta.simulator.environments.EnvironmentService;
import io.mrta.simulator.environments.EnvironmentTemplateRepository;
import io.mrta.simulator.environments.ProvisioningService;
import io.mrta.simulator.environments.TrainingEnvironment;
import io.mrta.simulator.platform.audit.PlatformAuditService;
import io.mrta.simulator.platform.auth.PlatformPrincipal;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.UncheckedIOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Instant;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import javax.sql.DataSource;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.support.TransactionTemplate;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * Environment snapshots, restore and reset (D5), generic over environment_table_registry,
 * so every table a later migration registers is covered without changes here.
 *
 * <ul>
 *   <li>Create: one REPEATABLE READ read-only transaction, so the archive is a consistent
 *       point-in-time copy even while the trainee keeps working.</li>
 *   <li>Restore and reset: one transaction holding the environment row lock. Every row of the
 *       environment is replaced, the epoch is bumped (fencing background jobs and simulated
 *       sessions started before), identity sequences are moved past restored ids. Either the
 *       whole environment changes or nothing does. A SAFETY snapshot of the state being
 *       replaced is taken first, so a restore or reset can itself be undone.</li>
 * </ul>
 */
@Service
public class SnapshotService {

    public enum Kind { MANUAL, SAFETY }

    public record Snapshot(UUID id, UUID environmentId, Kind kind, String name, String description, String schemaVersion,
            long rowCount, long sizeBytes, Instant createdAt) {
    }

    private record Stored(Snapshot snapshot, String sha256, String storageKey) {
    }

    private static final Logger log = LoggerFactory.getLogger(SnapshotService.class);
    private static final int INSERT_CHUNK = 500;

    private final EnvironmentService environments;
    private final EnvironmentTemplateRepository templates;
    private final io.mrta.simulator.environments.TrainingEnvironmentRepository environmentRepository;
    private final SnapshotStore store;
    private final PlatformAuditService audit;
    private final JdbcTemplate jdbc;
    private final JdbcTemplate streaming;
    private final TransactionTemplate tx;
    private final TransactionTemplate consistentRead;
    private final int manualQuota;
    private final long maxBytes;
    private final java.time.Duration safetyRetention;

    /** What an environment's snapshots use against its limits. */
    public record Usage(long manualCount, int manualQuota, long bytesUsed, long bytesQuota) {
    }

    public SnapshotService(EnvironmentService environments, EnvironmentTemplateRepository templates, SnapshotStore store,
            PlatformAuditService audit, DataSource dataSource, JdbcTemplate jdbc, PlatformTransactionManager txManager,
            @Value("${mrta.snapshots.manual-quota:5}") int manualQuota,
            @Value("${mrta.snapshots.max-bytes-per-environment:524288000}") long maxBytes,
            @Value("${mrta.snapshots.safety-retention:P30D}") java.time.Duration safetyRetention,
            io.mrta.simulator.environments.TrainingEnvironmentRepository environmentRepository) {
        this.environmentRepository = environmentRepository;
        this.environments = environments;
        this.templates = templates;
        this.store = store;
        this.audit = audit;
        this.jdbc = jdbc;
        this.streaming = new JdbcTemplate(dataSource);
        this.streaming.setFetchSize(1000);
        this.tx = new TransactionTemplate(txManager);
        this.consistentRead = new TransactionTemplate(txManager);
        consistentRead.setIsolationLevel(TransactionDefinition.ISOLATION_REPEATABLE_READ);
        consistentRead.setReadOnly(true);
        this.manualQuota = manualQuota;
        this.maxBytes = maxBytes;
        this.safetyRetention = safetyRetention;
    }

    private long bytesUsed(UUID environmentId) {
        Long n = jdbc.queryForObject("SELECT coalesce(sum(size_bytes), 0) FROM environment_snapshot WHERE environment_id = ?", Long.class, environmentId);
        return n == null ? 0 : n;
    }

    public Usage usage(UUID environmentId, PlatformPrincipal principal) {
        environments.requireOwned(environmentId, principal);
        return new Usage(manualCount(environmentId), manualQuota, bytesUsed(environmentId), maxBytes);
    }

    private static String mb(long bytes) {
        return String.format(java.util.Locale.ROOT, "%.1f MB", bytes / 1024.0 / 1024.0);
    }

    /** A manual snapshot of {@code size} must fit with everything already stored (safety snapshots are never refused). */
    private void checkBytes(UUID environmentId, long size) {
        long used = bytesUsed(environmentId);
        if (used + size > maxBytes) {
            throw ApiException.conflict("snapshot_storage_quota", "This snapshot (" + mb(size) + ") doesn't fit: your snapshots already use "
                    + mb(used) + " of " + mb(maxBytes) + ". Delete one first.");
        }
    }

    /**
     * Retention: automatic safety snapshots older than mrta.snapshots.safety-retention are removed (row first, then the
     * file). Manual snapshots stay until their owner deletes them.
     */
    @org.springframework.scheduling.annotation.Scheduled(fixedDelayString = "PT1H", initialDelayString = "PT2M")
    public int pruneSafetySnapshots() {
        java.sql.Timestamp before = java.sql.Timestamp.from(Instant.now().minus(safetyRetention));
        List<String> keys = tx.execute(t -> {
            List<String> k = jdbc.queryForList("DELETE FROM environment_snapshot WHERE kind = 'SAFETY' AND created_at < ? RETURNING storage_key",
                    String.class, before);
            k.forEach(key -> jdbc.update("INSERT INTO snapshot_object_deletion (storage_key) VALUES (?) ON CONFLICT DO NOTHING", key));
            return k;
        });
        keys.forEach(this::deleteQueued);
        if (!keys.isEmpty()) log.info("Removed {} safety snapshot(s) older than {}", keys.size(), safetyRetention);
        return keys.size();
    }

    // ── queries ─────────────────────────────────────────────────────────────────────

    private static final String COLS = "id, environment_id, kind, name, description, schema_version, row_count, size_bytes, created_at, sha256, storage_key";

    private List<Stored> rows(String where, Object... args) {
        return jdbc.query("SELECT " + COLS + " FROM environment_snapshot WHERE " + where + " ORDER BY created_at DESC", (rs, i) -> new Stored(
                new Snapshot(rs.getObject(1, UUID.class), rs.getObject(2, UUID.class), Kind.valueOf(rs.getString(3)), rs.getString(4),
                        rs.getString(5), rs.getString(6), rs.getLong(7), rs.getLong(8), rs.getTimestamp(9).toInstant()),
                rs.getString(10), rs.getString(11)), args);
    }

    private Stored require(UUID environmentId, UUID snapshotId) {
        return rows("environment_id = ? AND id = ?", environmentId, snapshotId).stream().findFirst()
                .orElseThrow(() -> ApiException.notFound("Snapshot"));
    }

    public List<Snapshot> list(UUID environmentId, PlatformPrincipal principal) {
        environments.requireOwned(environmentId, principal);
        return rows("environment_id = ?", environmentId).stream().map(Stored::snapshot).toList();
    }

    private String schemaVersion() {
        return jdbc.queryForObject(
                "SELECT version FROM flyway_schema_history WHERE success AND version IS NOT NULL ORDER BY installed_rank DESC LIMIT 1", String.class);
    }

    private List<String> registeredTables() {
        return jdbc.queryForList("SELECT table_name FROM environment_table_registry ORDER BY table_name", String.class);
    }

    // ── create ──────────────────────────────────────────────────────────────────────

    public Snapshot create(UUID environmentId, PlatformPrincipal principal, String name, String description) {
        TrainingEnvironment env = environments.requireUsable(environmentId, principal);
        String cleanName = clean(name, 80, "name");
        String cleanDescription = description == null || description.isBlank() ? null : clean(description, 500, "description");
        if (manualCount(environmentId) >= manualQuota) {
            throw ApiException.conflict("snapshot_quota", "This environment already has " + manualQuota
                    + " snapshots. Delete one before creating another.");
        }
        Snapshot s = capture(env, Kind.MANUAL, cleanName, cleanDescription, principal.accountId());
        audit.record(principal.accountId(), "SNAPSHOT_CREATED", "TrainingEnvironment", environmentId.toString(), true, null, cleanName);
        return s;
    }

    private long manualCount(UUID environmentId) {
        Long n = jdbc.queryForObject("SELECT count(*) FROM environment_snapshot WHERE environment_id = ? AND kind = 'MANUAL'", Long.class, environmentId);
        return n == null ? 0 : n;
    }

    private static String clean(String s, int max, String field) {
        String t = s == null ? "" : s.strip();
        if (t.isEmpty() || t.length() > max) {
            throw ApiException.badRequest("invalid_" + field, "The " + field + " must be 1 to " + max + " characters");
        }
        return t;
    }

    private Snapshot capture(TrainingEnvironment env, Kind kind, String name, String description, UUID by) {
        UUID id = UUID.randomUUID();
        String key = env.getId() + "/" + id + ".jsonl.gz";
        String schema = schemaVersion();
        Path tmp = null;
        try {
            tmp = Files.createTempFile("mrta-snapshot-", ".jsonl.gz");
            Path file = tmp;
            long rows;
            try (var scope = EnvironmentContext.enter(env.getId())) {
                rows = consistentRead.execute(s -> export(env, file, schema));
            }
            long size = Files.size(tmp);
            if (kind == Kind.MANUAL) checkBytes(env.getId(), size);
            String sha = SnapshotArchive.sha256(tmp);
            store.put(key, tmp);
            try {
                tx.executeWithoutResult(s -> {
                    // Serializes concurrent snapshot operations on this environment; quota re-checked under the lock.
                    jdbc.queryForObject("SELECT id FROM training_environment WHERE id = ? FOR UPDATE", UUID.class, env.getId());
                    List<Stored> oldSafety = List.of();
                    if (kind == Kind.MANUAL && manualCount(env.getId()) >= manualQuota) {
                        throw ApiException.conflict("snapshot_quota", "Snapshot quota reached");
                    }
                    if (kind == Kind.MANUAL) checkBytes(env.getId(), size);
                    if (kind == Kind.SAFETY) {
                        oldSafety = rows("environment_id = ? AND kind = 'SAFETY'", env.getId());
                        jdbc.update("DELETE FROM environment_snapshot WHERE environment_id = ? AND kind = 'SAFETY'", env.getId());
                    }
                    jdbc.update("INSERT INTO environment_snapshot (id, environment_id, kind, name, description, schema_version, format_version,"
                            + " row_count, size_bytes, sha256, storage_key, created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
                            id, env.getId(), kind.name(), name, description, schema, SnapshotArchive.FORMAT_VERSION, rows, size, sha, key, by);
                    oldSafety.forEach(o -> deleteQuietly(o.storageKey()));
                });
            } catch (RuntimeException e) {
                deleteQuietly(key);
                throw e;
            }
            log.info("Snapshot {} of environment {} ({}, {} rows, {} bytes)", id, env.getId(), kind, rows, size);
            return require(env.getId(), id).snapshot();
        } catch (IOException e) {
            throw new UncheckedIOException("Writing the snapshot failed", e);
        } finally {
            deleteTemp(tmp);
        }
    }

    private long export(TrainingEnvironment env, Path file, String schema) {
        try (OutputStream raw = Files.newOutputStream(file);
                SnapshotArchive.Writer w = new SnapshotArchive.Writer(raw, schema, env.getKind().name())) {
            for (String table : registeredTables()) {
                streaming.query("SELECT (to_jsonb(t) - 'environment_id')::text FROM \"" + table + "\" t WHERE environment_id = ?", rs -> {
                    try {
                        w.row(table, rs.getString(1));
                    } catch (IOException e) {
                        throw new UncheckedIOException(e);
                    }
                }, env.getId());
            }
            w.close();
            return w.rows();
        } catch (IOException e) {
            throw new UncheckedIOException(e);
        }
    }

    // ── rename / delete ─────────────────────────────────────────────────────────────

    public Snapshot update(UUID environmentId, UUID snapshotId, PlatformPrincipal principal, String name, String description,
            boolean descriptionPresent) {
        environments.requireOwned(environmentId, principal);
        Stored s = require(environmentId, snapshotId);
        String n = name == null ? s.snapshot().name() : clean(name, 80, "name");
        String d = !descriptionPresent ? s.snapshot().description()
                : description == null || description.isBlank() ? null : clean(description, 500, "description");
        jdbc.update("UPDATE environment_snapshot SET name = ?, description = ? WHERE id = ?", n, d, snapshotId);
        return require(environmentId, snapshotId).snapshot();
    }

    public void delete(UUID environmentId, UUID snapshotId, PlatformPrincipal principal) {
        environments.requireOwned(environmentId, principal);
        Stored s = require(environmentId, snapshotId);
        tx.executeWithoutResult(t -> {
            jdbc.update("INSERT INTO snapshot_object_deletion (storage_key) VALUES (?) ON CONFLICT DO NOTHING", s.storageKey());
            jdbc.update("DELETE FROM environment_snapshot WHERE id = ?", snapshotId);
        });
        deleteQueued(s.storageKey());
        audit.record(principal.accountId(), "SNAPSHOT_DELETED", "TrainingEnvironment", environmentId.toString(), true, null, s.snapshot().name());
    }

    /** What a safety snapshot taken before another replacing operation saved (its integrity hash for the record). */
    public record SafetyCopy(Snapshot snapshot, String sha256) {
    }

    /**
     * Takes the environment's safety snapshot (replacing the previous one) before an operation that rewrites it, such as
     * a customization. The owner can restore it like any other.
     */
    public SafetyCopy safetyBefore(UUID environmentId, PlatformPrincipal principal, String name) {
        TrainingEnvironment env = environments.requireUsable(environmentId, principal);
        Snapshot s = capture(env, Kind.SAFETY, clean(name, 80, "name"), null, principal.accountId());
        return new SafetyCopy(s, require(environmentId, s.id()).sha256());
    }

    // ── restore / reset ─────────────────────────────────────────────────────────────

    public Snapshot restore(UUID environmentId, UUID snapshotId, PlatformPrincipal principal) {
        TrainingEnvironment env = environments.requireUsable(environmentId, principal);
        Stored s = require(environmentId, snapshotId);
        if (!s.snapshot().schemaVersion().equals(schemaVersion())) {
            throw ApiException.conflict("snapshot_incompatible", "This snapshot was taken with schema version "
                    + s.snapshot().schemaVersion() + " and can't be restored into version " + schemaVersion());
        }
        Path local = null;
        try {
            // A private, verified copy first: the safety snapshot below may replace the one being restored.
            local = Files.createTempFile("mrta-restore-", ".jsonl.gz");
            try (InputStream in = store.open(s.storageKey())) {
                Files.copy(in, local, java.nio.file.StandardCopyOption.REPLACE_EXISTING);
            }
            if (!SnapshotArchive.sha256(local).equals(s.sha256())) {
                throw ApiException.conflict("snapshot_corrupt", "The snapshot file is damaged and can't be restored");
            }
            capture(env, Kind.SAFETY, "Before restoring \"" + s.snapshot().name() + "\"", null, principal.accountId());
            Path file = local;
            try (var scope = EnvironmentContext.enter(environmentId)) {
                tx.executeWithoutResult(t -> {
                    lockAndClear(environmentId);
                    load(environmentId, file);
                    finishReplace(environmentId);
                });
            }
            audit.record(principal.accountId(), "SNAPSHOT_RESTORED", "TrainingEnvironment", environmentId.toString(), true, null, s.snapshot().name());
            log.info("Restored snapshot {} into environment {}", snapshotId, environmentId);
            return s.snapshot();
        } catch (IOException e) {
            throw new UncheckedIOException("Restoring the snapshot failed", e);
        } finally {
            deleteTemp(local);
        }
    }

    /** Back to the current baseline; the trainee's state is kept as the safety snapshot. */
    public void reset(UUID environmentId, PlatformPrincipal principal) {
        TrainingEnvironment env = environments.requireUsable(environmentId, principal);
        var template = templates.latest(ProvisioningService.BASELINE_TEMPLATE)
                .orElseThrow(() -> ApiException.conflict("no_template", "No baseline template is installed"));
        capture(env, Kind.SAFETY, "Before reset to baseline", null, principal.accountId());
        try (var scope = EnvironmentContext.enter(environmentId)) {
            tx.executeWithoutResult(t -> {
                lockAndClear(environmentId);
                // The clone function only fills environments that are provisioning (and empty).
                jdbc.update("UPDATE training_environment SET status = 'PROVISIONING' WHERE id = ?", environmentId);
                jdbc.queryForObject("SELECT clone_environment_from_template(?, ?)", Integer.class, template.environmentId(), environmentId);
                jdbc.update("UPDATE training_environment SET status = 'READY', template_id = ? WHERE id = ?", template.id(), environmentId);
                finishReplace(environmentId);
            });
        }
        audit.record(principal.accountId(), "ENVIRONMENT_RESET", "TrainingEnvironment", environmentId.toString(), true, null,
                "baseline v" + template.version());
    }

    // ── deleting an environment ─────────────────────────────────────────────────────

    /**
     * Permanently deletes one of the caller's environments: every simulated row, its snapshots (rows and files) and the
     * environment itself. The caller must type the environment's name. Template environments can't be deleted, and
     * neither can one that a restore or reset is working on. Marked DELETING first (committed), so background jobs and
     * the simulator stop picking it up; then one transaction clears and removes it. Platform audit history is kept.
     */
    public void deleteEnvironment(UUID environmentId, PlatformPrincipal principal, String confirmName) {
        TrainingEnvironment env = environments.requireOwned(environmentId, principal);
        if (confirmName == null || !confirmName.equals(env.getName())) {
            requireDeletable(env);
            throw ApiException.badRequest("confirmation_mismatch", "Type the environment's name exactly to delete it");
        }
        if (!deleteEnvironmentNow(env, principal.accountId(), env.getName())) {
            throw ApiException.conflict("environment_busy", "The environment is being restored or reset; try again when it finishes");
        }
    }

    private void requireDeletable(TrainingEnvironment env) {
        Integer templates = jdbc.queryForObject("SELECT count(*) FROM environment_template WHERE environment_id = ?", Integer.class, env.getId());
        if (env.getKind() != EnvironmentKind.TRAINEE || (templates != null && templates > 0)) {
            throw ApiException.conflict("template_environment", "A baseline template's or the imported developer environment can't be deleted here");
        }
    }

    /**
     * Automatic cleanup (inactive accounts, expired guests): deletes one environment of {@code ownerId}, exactly as the
     * owner deleting it would. Only TRAINEE environments: a template or the imported developer environment is refused
     * (IllegalStateException), whoever owns it. Returns false if the environment is busy being restored (try again on
     * the next run) and true once it is gone, including when it was already gone (idempotent).
     */
    public boolean deleteForCleanup(UUID environmentId, UUID ownerId, String reason) {
        TrainingEnvironment env = environmentRepository.findById(environmentId).orElse(null);
        if (env == null) return true;
        if (!env.isOwnedBy(ownerId)) throw new IllegalStateException("Environment " + environmentId + " is not owned by the account being deleted");
        try {
            requireDeletable(env);
        } catch (ApiException e) {
            throw new IllegalStateException("Refusing to delete protected environment " + environmentId);
        }
        return deleteEnvironmentNow(env, null, reason);
    }

    /**
     * Deletes the environment: marks it DELETING (the heartbeat and every request stop using it at once), then in ONE
     * environment-scoped transaction clears every environment table for this id only, its snapshot rows and the
     * environment row, and queues its snapshot files for removal from storage. The files are removed after commit;
     * any that can't be are retried by {@link #processStorageDeletions}.
     */
    private boolean deleteEnvironmentNow(TrainingEnvironment env, UUID actorId, String detail) {
        requireDeletable(env);
        UUID environmentId = env.getId();
        int marked = jdbc.update("UPDATE training_environment SET status = 'DELETING', epoch = epoch + 1 WHERE id = ? AND status <> 'RESTORING'",
                environmentId);
        if (marked == 0) {
            return false;
        }
        List<String> keys;
        try (var scope = EnvironmentContext.enter(environmentId)) {
            keys = tx.execute(t -> {
                List<String> k = jdbc.queryForList("SELECT storage_key FROM environment_snapshot WHERE environment_id = ?", String.class, environmentId);
                lockAndClear(environmentId);
                for (String key : k) {
                    jdbc.update("INSERT INTO snapshot_object_deletion (storage_key) VALUES (?) ON CONFLICT DO NOTHING", key);
                }
                jdbc.update("DELETE FROM environment_snapshot WHERE environment_id = ?", environmentId);
                jdbc.update("DELETE FROM training_environment WHERE id = ?", environmentId);
                return k;
            });
        }
        keys.forEach(this::deleteQueued);
        audit.record(actorId, "ENVIRONMENT_DELETED", "TrainingEnvironment", environmentId.toString(), true, null, detail);
        log.info("Deleted environment {} ({} snapshot file(s))", environmentId, keys.size());
        return true;
    }

    /** Removes a queued snapshot file from storage; on success it leaves the queue, on failure it stays for a retry. */
    private void deleteQueued(String key) {
        try {
            store.delete(key);
            jdbc.update("DELETE FROM snapshot_object_deletion WHERE storage_key = ?", key);
        } catch (IOException | RuntimeException e) {
            log.warn("Couldn't delete snapshot file {} yet; will retry", key);
            jdbc.update("UPDATE snapshot_object_deletion SET attempts = attempts + 1, last_error = ? WHERE storage_key = ?",
                    e.getClass().getSimpleName(), key);
        }
    }

    /**
     * Retries snapshot files whose removal from storage didn't finish (store unavailable, or a crash between the database
     * commit and the storage call). Idempotent: deleting a file that is already gone succeeds.
     */
    @org.springframework.scheduling.annotation.Scheduled(fixedDelayString = "${mrta.snapshots.storage-retry-interval:PT10M}", initialDelayString = "PT1M")
    public int processStorageDeletions() {
        List<String> keys = jdbc.queryForList("SELECT storage_key FROM snapshot_object_deletion ORDER BY queued_at LIMIT 500", String.class);
        keys.forEach(this::deleteQueued);
        Integer left = jdbc.queryForObject("SELECT count(*) FROM snapshot_object_deletion", Integer.class);
        return left == null ? 0 : left;
    }

    private void lockAndClear(UUID environmentId) {
        jdbc.queryForObject("SELECT id FROM training_environment WHERE id = ? FOR UPDATE", UUID.class, environmentId);
        jdbc.execute("SET CONSTRAINTS ALL DEFERRED");
        for (String table : registeredTables()) {
            jdbc.update("DELETE FROM \"" + table + "\" WHERE environment_id = ?", environmentId);
        }
    }

    private void load(UUID environmentId, Path file) {
        Set<String> allowed = new HashSet<>(registeredTables());
        Map<String, ArrayNode> pending = new HashMap<>();
        try (InputStream in = Files.newInputStream(file)) {
            SnapshotArchive.read(in, (table, row) -> {
                if (!allowed.contains(table)) {
                    throw new IOException("Snapshot contains an unknown table " + table);
                }
                ArrayNode chunk = pending.computeIfAbsent(table, k -> SnapshotArchive.JSON.createArrayNode());
                chunk.add(row);
                if (chunk.size() >= INSERT_CHUNK) {
                    insertChunk(environmentId, table, chunk);
                }
            });
        } catch (IOException e) {
            throw ApiException.conflict("snapshot_corrupt", "The snapshot file can't be read: " + e.getMessage());
        }
        pending.forEach((table, chunk) -> insertChunk(environmentId, table, chunk));
    }

    private void insertChunk(UUID environmentId, String table, ArrayNode chunk) {
        if (chunk.isEmpty()) {
            return;
        }
        jdbc.update("INSERT INTO \"" + table + "\" SELECT (jsonb_populate_record(null::\"" + table
                + "\", r || jsonb_build_object('environment_id', ?::text))).* FROM jsonb_array_elements(?::jsonb) r",
                environmentId.toString(), chunk.toString());
        chunk.removeAll();
    }

    private void finishReplace(UUID environmentId) {
        for (String table : jdbc.queryForList("""
                SELECT r.table_name FROM environment_table_registry r
                JOIN information_schema.columns c ON c.table_schema = 'public' AND c.table_name = r.table_name
                WHERE c.column_name = 'id' AND c.is_identity = 'YES'""", String.class)) {
            jdbc.queryForObject("SELECT sync_identity_sequence(?)", Long.class, table);
        }
        // Fences background jobs and simulated sessions that started against the old state.
        jdbc.update("UPDATE training_environment SET epoch = epoch + 1 WHERE id = ?", environmentId);
    }

    private void deleteQuietly(String key) {
        try {
            store.delete(key);
        } catch (IOException e) {
            log.warn("Couldn't delete snapshot file {}", key, e);
        }
    }

    private static void deleteTemp(Path p) {
        if (p != null) {
            try {
                Files.deleteIfExists(p);
            } catch (IOException ignored) {
                // temp file; the OS cleans it eventually
            }
        }
    }

}
