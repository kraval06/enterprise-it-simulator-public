package io.mrta.simulator.platform.guest;

import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.security.SecureRandom;
import java.time.Clock;
import java.time.Duration;
import java.util.Base64;
import java.util.Iterator;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;

/**
 * Proof of work for starting a guest demo: a cheap speed bump for scripts that would create demos in bulk, invisible to
 * a person (the browser solves it in a second or two). The server issues a signed challenge (HMAC, valid 5 minutes);
 * the client finds a nonce such that SHA-256(challenge + ":" + nonce) starts with {@code difficulty} zero bits; each
 * challenge is accepted once. Stateless apart from the used-challenge set; the key is per process, so outstanding
 * challenges simply expire on a restart.
 */
@Component
public class GuestChallenges {

    static final Duration VALIDITY = Duration.ofMinutes(5);

    public record Challenge(String challenge, int difficulty) {
    }

    private final byte[] key = new byte[32];
    private final int difficulty;
    private final Clock clock;
    private final SecureRandom random = new SecureRandom();
    private final Map<String, Long> used = new ConcurrentHashMap<>();

    public GuestChallenges(@Value("${mrta.guests.proof-of-work-bits:18}") int difficulty, Clock clock) {
        if (difficulty < 0 || difficulty > 28) throw new IllegalArgumentException("mrta.guests.proof-of-work-bits must be 0-28");
        this.difficulty = difficulty;
        this.clock = clock;
        random.nextBytes(key);
    }

    public Challenge issue() {
        byte[] nonce = new byte[16];
        random.nextBytes(nonce);
        long expires = clock.millis() + VALIDITY.toMillis();
        String payload = Base64.getUrlEncoder().withoutPadding().encodeToString(ByteBuffer.allocate(24).put(nonce).putLong(expires).array());
        return new Challenge(payload + "." + sign(payload), difficulty);
    }

    /** True once per valid, unexpired, correctly solved challenge. */
    public boolean redeem(String challenge, String solution) {
        if (challenge == null || solution == null || solution.length() > 32 || challenge.length() > 200) return false;
        int dot = challenge.indexOf('.');
        if (dot < 0) return false;
        String payload = challenge.substring(0, dot);
        if (!MessageDigest.isEqual(sign(payload).getBytes(StandardCharsets.US_ASCII), challenge.substring(dot + 1).getBytes(StandardCharsets.US_ASCII))) {
            return false;
        }
        long expires;
        try {
            expires = ByteBuffer.wrap(Base64.getUrlDecoder().decode(payload)).getLong(16);
        } catch (RuntimeException e) {
            return false;
        }
        long now = clock.millis();
        if (now > expires || !leadingZeroBits(sha256(challenge + ":" + solution), difficulty)) return false;
        purge(now);
        return used.putIfAbsent(payload, expires) == null;
    }

    private void purge(long now) {
        for (Iterator<Map.Entry<String, Long>> it = used.entrySet().iterator(); it.hasNext();) {
            if (it.next().getValue() < now) it.remove();
        }
    }

    static boolean leadingZeroBits(byte[] hash, int bits) {
        for (int i = 0; i < bits; i++) {
            if ((hash[i / 8] & (0x80 >>> (i % 8))) != 0) return false;
        }
        return true;
    }

    static byte[] sha256(String s) {
        try {
            return MessageDigest.getInstance("SHA-256").digest(s.getBytes(StandardCharsets.UTF_8));
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException(e);
        }
    }

    private String sign(String payload) {
        try {
            Mac mac = Mac.getInstance("HmacSHA256");
            mac.init(new SecretKeySpec(key, "HmacSHA256"));
            return Base64.getUrlEncoder().withoutPadding().encodeToString(mac.doFinal(payload.getBytes(StandardCharsets.US_ASCII)));
        } catch (Exception e) {
            throw new IllegalStateException(e);
        }
    }

    /** Solves a challenge (tests and tools; the browser has its own copy). */
    public static String solve(String challenge, int difficulty) {
        for (long n = 0;; n++) {
            String s = Long.toString(n, 36);
            if (leadingZeroBits(sha256(challenge + ":" + s), difficulty)) return s;
        }
    }
}
