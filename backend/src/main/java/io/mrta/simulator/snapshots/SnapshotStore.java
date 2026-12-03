package io.mrta.simulator.snapshots;

import java.io.IOException;
import java.io.InputStream;
import java.nio.file.Path;

/** Where snapshot archives live. Local disk by default; an S3-compatible store can implement the same contract. */
public interface SnapshotStore {

    /** Stores the finished archive at {@code key} (the file is moved or copied; the caller deletes the original). */
    void put(String key, Path archive) throws IOException;

    InputStream open(String key) throws IOException;

    void delete(String key) throws IOException;

    boolean exists(String key) throws IOException;
}
