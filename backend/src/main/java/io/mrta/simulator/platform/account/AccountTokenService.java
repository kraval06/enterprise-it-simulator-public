package io.mrta.simulator.platform.account;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.security.SecureRandom;
import java.sql.Timestamp;
import java.time.Duration;
import java.time.Instant;
import java.util.Base64;
import java.util.HexFormat;
import java.util.Optional;
import java.util.UUID;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Propagation;
import org.springframework.transaction.annotation.Transactional;

/**
 * One-time tokens for email verification and password reset (platform_account_token). The raw token (256 random bits)
 * only ever goes into the mail; the table holds its SHA-256. Issuing a token voids the account's earlier unused tokens
 * for the same purpose; consuming one marks it used, so a link works once.
 */
@Service
public class AccountTokenService {

    public enum Purpose { VERIFY_EMAIL, RESET_PASSWORD }

    private static final SecureRandom RANDOM = new SecureRandom();
    private final JdbcClient jdbc;

    public AccountTokenService(JdbcClient jdbc) {
        this.jdbc = jdbc;
    }

    static String hash(String raw) {
        try {
            return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(raw.getBytes(StandardCharsets.UTF_8)));
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException(e);
        }
    }

    @Transactional(propagation = Propagation.MANDATORY)
    public String issue(UUID accountId, Purpose purpose, Duration ttl) {
        byte[] bytes = new byte[32];
        RANDOM.nextBytes(bytes);
        String raw = Base64.getUrlEncoder().withoutPadding().encodeToString(bytes);
        jdbc.sql("UPDATE platform_account_token SET used_at = now() WHERE account_id = ? AND purpose = ? AND used_at IS NULL")
                .params(accountId, purpose.name()).update();
        jdbc.sql("INSERT INTO platform_account_token (id, account_id, purpose, token_hash, expires_at) VALUES (?, ?, ?, ?, ?)")
                .params(UUID.randomUUID(), accountId, purpose.name(), hash(raw), Timestamp.from(Instant.now().plus(ttl))).update();
        return raw;
    }

    /** The account the token belongs to, if it is valid (right purpose, unused, not expired); it is used up either way. */
    @Transactional(propagation = Propagation.MANDATORY)
    public Optional<UUID> consume(String raw, Purpose purpose) {
        if (raw == null || raw.isBlank() || raw.length() > 100) return Optional.empty();
        return jdbc.sql("""
                UPDATE platform_account_token SET used_at = now()
                WHERE token_hash = ? AND purpose = ? AND used_at IS NULL AND expires_at > now()
                RETURNING account_id""").params(hash(raw.trim()), purpose.name()).query(UUID.class).optional();
    }
}
