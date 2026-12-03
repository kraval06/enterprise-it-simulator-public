package io.mrta.simulator.snapshots;

import java.io.IOException;
import java.io.InputStream;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;

/** Snapshot archives as files under {@code mrta.snapshots.dir} (the default store). Keys are generated, never user input. */
@Component
@org.springframework.boot.autoconfigure.condition.ConditionalOnProperty(name = "mrta.snapshots.store", havingValue = "local", matchIfMissing = true)
class LocalSnapshotStore implements SnapshotStore {

    private final Path root;

    LocalSnapshotStore(@Value("${mrta.snapshots.dir:./data/snapshots}") String dir) throws IOException {
        this.root = Path.of(dir).toAbsolutePath().normalize();
        Files.createDirectories(root);
    }

    private Path resolve(String key) {
        if (!key.matches("[a-f0-9-]+/[a-f0-9-]+\\.jsonl\\.gz")) {
            throw new IllegalArgumentException("Bad snapshot key");
        }
        return root.resolve(key);
    }

    @Override
    public void put(String key, Path archive) throws IOException {
        Path target = resolve(key);
        Files.createDirectories(target.getParent());
        Path tmp = target.resolveSibling(target.getFileName() + ".part");
        Files.copy(archive, tmp, StandardCopyOption.REPLACE_EXISTING);
        Files.move(tmp, target, StandardCopyOption.ATOMIC_MOVE);
    }

    @Override
    public InputStream open(String key) throws IOException {
        return Files.newInputStream(resolve(key));
    }

    @Override
    public void delete(String key) throws IOException {
        Files.deleteIfExists(resolve(key));
    }

    @Override
    public boolean exists(String key) {
        return Files.isRegularFile(resolve(key));
    }
}
