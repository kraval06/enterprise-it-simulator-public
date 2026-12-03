package io.mrta.simulator.config;

import io.mrta.simulator.common.tenancy.EnvironmentContext;
import io.mrta.simulator.common.tenancy.MutationSweep;
import io.mrta.simulator.environments.EnvironmentScopeInterceptor;
import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.io.IOException;
import java.util.List;
import java.util.Set;
import java.util.UUID;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.web.filter.OncePerRequestFilter;
import org.springframework.web.util.ContentCachingResponseWrapper;

/**
 * Runs the {@link MutationSweep}s after a state-changing environment request that did not fail with a 5xx (legacy
 * withApiErrors sweeps after any handled response, 4xx included) and
 * BEFORE the response reaches the client: the body is buffered, the sweeps run, then it is sent.
 * So a client that re-reads after its POST sees the swept state, exactly as with the legacy backend.
 */
class MutationSweepFilter extends OncePerRequestFilter {

    private static final Logger log = LoggerFactory.getLogger(MutationSweepFilter.class);
    private static final Set<String> SAFE = Set.of("GET", "HEAD", "OPTIONS", "TRACE");

    private final List<MutationSweep> sweeps;

    MutationSweepFilter(List<MutationSweep> sweeps) {
        this.sweeps = sweeps;
    }

    @Override
    protected boolean shouldNotFilter(HttpServletRequest request) {
        return SAFE.contains(request.getMethod()) || !request.getRequestURI().startsWith("/api/v1/");
    }

    @Override
    protected void doFilterInternal(HttpServletRequest req, HttpServletResponse res, FilterChain chain) throws ServletException, IOException {
        ContentCachingResponseWrapper buffered = new ContentCachingResponseWrapper(res);
        try {
            chain.doFilter(req, buffered);
            Object env = req.getAttribute(EnvironmentScopeInterceptor.ENVIRONMENT_ATTR);
            if (env instanceof UUID id && buffered.getStatus() < 500 && !sweeps.isEmpty()) {
                try (var scope = EnvironmentContext.enter(id)) {
                    for (MutationSweep s : sweeps) {
                        try {
                            s.afterMutation(id);
                        } catch (RuntimeException e) {
                            log.error("[lifecycle] sweep after request failed: {}", s.getClass().getSimpleName(), e);
                        }
                    }
                }
            }
        } finally {
            buffered.copyBodyToResponse();
        }
    }
}
