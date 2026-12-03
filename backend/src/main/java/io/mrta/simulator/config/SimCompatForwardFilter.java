package io.mrta.simulator.config;

import io.mrta.simulator.common.api.ProblemResponses;
import io.mrta.simulator.environments.ActiveEnvironment;
import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import jakarta.servlet.http.HttpSession;
import java.io.IOException;
import java.util.UUID;
import org.springframework.http.HttpStatus;
import org.springframework.web.filter.OncePerRequestFilter;

/**
 * The existing frontend calls {@code /api/<x>} (Next.js rewrites it to {@code /api/v1/sim/<x>}).
 * This forwards it to {@code /api/v1/environments/<active environment>/<x>}, so the UI keeps its
 * URLs and every environment-scoped controller serves both. Runs after Spring Security (the
 * platform sign-in and CSRF are already enforced); the environment comes only from the server
 * session, and the forwarded request still goes through the ownership/readiness interceptor.
 */
class SimCompatForwardFilter extends OncePerRequestFilter {

    static final String PREFIX = "/api/v1/sim/";

    @Override
    protected boolean shouldNotFilter(HttpServletRequest request) {
        return !request.getRequestURI().startsWith(request.getContextPath() + PREFIX);
    }

    @Override
    protected void doFilterInternal(HttpServletRequest req, HttpServletResponse res, FilterChain chain) throws ServletException, IOException {
        HttpSession session = req.getSession(false);
        Object env = session == null ? null : session.getAttribute(ActiveEnvironment.SESSION_KEY);
        if (!(env instanceof UUID id)) {
            ProblemResponses.write(res, HttpStatus.CONFLICT, "no_active_environment", "Choose a training environment first");
            return;
        }
        String rest = req.getRequestURI().substring(req.getContextPath().length() + PREFIX.length());
        String path = "/api/v1/environments/" + id + "/" + rest;
        req.setAttribute(io.mrta.simulator.common.api.ApiExceptionHandler.COMPAT_ATTR, Boolean.TRUE);
        // Rewrites the path in place (not a RequestDispatcher forward, which would close the
        // response before the mutation sweep's buffered body is sent).
        chain.doFilter(new jakarta.servlet.http.HttpServletRequestWrapper(req) {
            @Override
            public String getRequestURI() {
                return req.getContextPath() + path;
            }

            @Override
            public StringBuffer getRequestURL() {
                StringBuffer url = new StringBuffer(req.getScheme()).append("://").append(req.getServerName());
                return url.append(':').append(req.getServerPort()).append(getRequestURI());
            }

            @Override
            public String getServletPath() {
                return path;
            }

            @Override
            public String getPathInfo() {
                return null;
            }
        }, res);
    }
}
