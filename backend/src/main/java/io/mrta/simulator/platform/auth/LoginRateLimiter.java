package io.mrta.simulator.platform.auth;

import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;

/**
 * Fixed-window attempt limiter for sign-in, registration and password reset. Keys are
 * e.g. "login:ip:1.2.3.4" and "login:email:x@y". In-process, which is enough for a single
 * instance (no Redis). The map is pruned so it can't grow without bound.
 */
@Component
public class LoginRateLimiter {

    private record Window(Instant start, int count) {
    }

    private final Map<String, Window> windows = new ConcurrentHashMap<>();
    private final Duration window;
    private final Clock clock;

    @org.springframework.beans.factory.annotation.Autowired
    public LoginRateLimiter(@Value("${mrta.auth.rate-limit-window:PT15M}") Duration window) {
        this(window, Clock.systemUTC());
    }

    LoginRateLimiter(Duration window, Clock clock) {
        this.window = window;
        this.clock = clock;
    }

    /** Records an attempt; returns false if {@code key} already used {@code limit} attempts in this window. */
    public boolean tryAcquire(String key, int limit) {
        Instant now = clock.instant();
        if (windows.size() > 50_000) {
            windows.values().removeIf(w -> w.start().plus(window).isBefore(now));
        }
        Window next = windows.compute(key, (k, w) -> (w == null || w.start().plus(window).isBefore(now))
                ? new Window(now, 1)
                : new Window(w.start(), w.count() + 1));
        return next.count() <= limit;
    }

    /** Clears a key (after a successful sign-in, its failures stop counting). */
    public void reset(String key) {
        windows.remove(key);
    }
}
