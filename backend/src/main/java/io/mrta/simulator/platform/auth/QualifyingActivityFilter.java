package io.mrta.simulator.platform.auth;

import io.mrta.simulator.platform.account.AccountActivityService;
import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.io.IOException;
import java.util.Set;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.security.core.context.SecurityContextHolder;
import org.springframework.web.filter.OncePerRequestFilter;

/**
 * After a request completes, records qualifying account activity (AccountActivityService) when it was a successful,
 * state-changing request in a signed-in platform session. Reads never count, so polling, event streams and open tabs
 * don't keep an account alive. Signing out doesn't count either. Recording never fails the request.
 */
public class QualifyingActivityFilter extends OncePerRequestFilter {

    private static final Logger log = LoggerFactory.getLogger(QualifyingActivityFilter.class);
    private static final Set<String> STATE_CHANGING = Set.of("POST", "PUT", "PATCH", "DELETE");
    /** Requests that change state but aren't the person using the platform. */
    private static final Set<String> EXCLUDED = Set.of("/api/v1/auth/logout");

    private final AccountActivityService activity;

    public QualifyingActivityFilter(AccountActivityService activity) {
        this.activity = activity;
    }

    /** Whether a completed request is qualifying activity (pure: the rule, separately testable). */
    public static boolean qualifies(String method, String path, int status) {
        return STATE_CHANGING.contains(method) && status < 400 && path != null && path.startsWith("/api/") && !EXCLUDED.contains(path);
    }

    @Override
    protected boolean shouldNotFilter(HttpServletRequest request) {
        return !STATE_CHANGING.contains(request.getMethod());
    }

    @Override
    protected void doFilterInternal(HttpServletRequest req, HttpServletResponse res, FilterChain chain) throws ServletException, IOException {
        // Who was signed in when the request arrived (a sign-out clears the context during the request).
        var auth = SecurityContextHolder.getContext().getAuthentication();
        PlatformPrincipal before = auth != null && auth.getPrincipal() instanceof PlatformPrincipal p ? p : null;
        // Buffered, so the activity is recorded before the client has its answer (a following read sees it).
        var buffered = new org.springframework.web.util.ContentCachingResponseWrapper(res);
        try {
            chain.doFilter(req, buffered);
            if (before != null && qualifies(req.getMethod(), req.getRequestURI(), buffered.getStatus())) {
                try {
                    activity.record(before.accountId());
                } catch (RuntimeException e) {
                    log.warn("Couldn't record account activity: {}", e.getMessage());
                }
            }
        } finally {
            buffered.copyBodyToResponse();
        }
    }
}
