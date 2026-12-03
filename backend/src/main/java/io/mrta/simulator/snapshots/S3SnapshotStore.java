package io.mrta.simulator.snapshots;

import java.io.IOException;
import java.io.InputStream;
import java.net.URI;
import java.nio.file.Path;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.DisposableBean;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.stereotype.Component;
import software.amazon.awssdk.auth.credentials.AwsBasicCredentials;
import software.amazon.awssdk.auth.credentials.StaticCredentialsProvider;
import software.amazon.awssdk.core.exception.SdkException;
import software.amazon.awssdk.core.sync.RequestBody;
import software.amazon.awssdk.http.urlconnection.UrlConnectionHttpClient;
import software.amazon.awssdk.regions.Region;
import software.amazon.awssdk.services.s3.S3Client;
import software.amazon.awssdk.services.s3.S3Configuration;
import software.amazon.awssdk.services.s3.model.NoSuchKeyException;
import software.amazon.awssdk.services.s3.model.S3Exception;

/**
 * Snapshot archives in an S3-compatible bucket ({@code mrta.snapshots.store=s3}): OCI Object Storage's S3 compatibility
 * endpoint ({@code https://<namespace>.compat.objectstorage.<region>.oraclecloud.com}, path-style), MinIO or AWS S3.
 * Objects are written whole (archives are far below the 5 GB single-PUT limit) with their SHA-256 checked on restore by
 * the caller, as for local files. Keys are generated, never user input; an optional prefix keeps installations apart.
 */
@Component
@ConditionalOnProperty(name = "mrta.snapshots.store", havingValue = "s3")
class S3SnapshotStore implements SnapshotStore, DisposableBean {

    private static final Logger log = LoggerFactory.getLogger(S3SnapshotStore.class);

    private final S3Client s3;
    private final String bucket;
    private final String prefix;

    S3SnapshotStore(@Value("${mrta.snapshots.s3.endpoint}") String endpoint, @Value("${mrta.snapshots.s3.region}") String region,
            @Value("${mrta.snapshots.s3.bucket}") String bucket, @Value("${mrta.snapshots.s3.access-key}") String accessKey,
            @Value("${mrta.snapshots.s3.secret-key}") String secretKey, @Value("${mrta.snapshots.s3.prefix:snapshots/}") String prefix,
            @Value("${mrta.snapshots.s3.path-style:true}") boolean pathStyle) {
        if (bucket.isBlank() || accessKey.isBlank() || secretKey.isBlank()) {
            throw new IllegalStateException("mrta.snapshots.store=s3 needs MRTA_S3_BUCKET, MRTA_S3_ACCESS_KEY and MRTA_S3_SECRET_KEY");
        }
        var builder = S3Client.builder()
                .region(Region.of(region))
                .credentialsProvider(StaticCredentialsProvider.create(AwsBasicCredentials.create(accessKey, secretKey)))
                .httpClientBuilder(UrlConnectionHttpClient.builder())
                .serviceConfiguration(S3Configuration.builder().pathStyleAccessEnabled(pathStyle).checksumValidationEnabled(true).build());
        if (!endpoint.isBlank()) builder.endpointOverride(URI.create(endpoint));
        this.s3 = builder.build();
        this.bucket = bucket;
        this.prefix = prefix;
        log.info("Snapshots: S3-compatible bucket {} at {} (prefix {})", bucket, endpoint.isBlank() ? "AWS" : endpoint, prefix);
    }

    private String object(String key) {
        if (!key.matches("[a-f0-9-]+/[a-f0-9-]+\\.jsonl\\.gz")) {
            throw new IllegalArgumentException("Bad snapshot key");
        }
        return prefix + key;
    }

    private static IOException io(String what, SdkException e) {
        return new IOException(what + " failed in the snapshot bucket: " + e.getMessage(), e);
    }

    @Override
    public void put(String key, Path archive) throws IOException {
        try {
            s3.putObject(r -> r.bucket(bucket).key(object(key)).contentType("application/gzip"), RequestBody.fromFile(archive));
        } catch (SdkException e) {
            throw io("Storing a snapshot", e);
        }
    }

    @Override
    public InputStream open(String key) throws IOException {
        try {
            return s3.getObject(r -> r.bucket(bucket).key(object(key)));
        } catch (NoSuchKeyException e) {
            throw new java.nio.file.NoSuchFileException(key);
        } catch (SdkException e) {
            throw io("Reading a snapshot", e);
        }
    }

    @Override
    public void delete(String key) throws IOException {
        try {
            s3.deleteObject(r -> r.bucket(bucket).key(object(key)));
        } catch (SdkException e) {
            throw io("Deleting a snapshot", e);
        }
    }

    @Override
    public boolean exists(String key) throws IOException {
        try {
            s3.headObject(r -> r.bucket(bucket).key(object(key)));
            return true;
        } catch (NoSuchKeyException e) {
            return false;
        } catch (S3Exception e) {
            if (e.statusCode() == 404) return false;
            throw io("Checking a snapshot", e);
        } catch (SdkException e) {
            throw io("Checking a snapshot", e);
        }
    }

    @Override
    public void destroy() {
        s3.close();
    }
}
