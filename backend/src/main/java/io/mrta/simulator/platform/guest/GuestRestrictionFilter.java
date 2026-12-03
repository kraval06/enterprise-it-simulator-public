package io.mrta.simulator.platform.guest;

import io.mrta.simulator.platform.auth.PlatformPrincipal;
import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.io.IOException;
import java.util.List;
import java.util.regex.Pattern;
import org.springframework.security.core.context.SecurityContextHolder;
import org.springframework.web.filter.OncePerRequestFilter;

/**
 * What a guest demo can't do, refused before any controller runs (403 guest_restricted). A guest can use everything
 * inside its own environment (the whole simulator), but not:
 * <ul>
 * <li>create more environments, delete theirs (ending the demo does that), or rewrite it with a customization;</li>
 * <li>create, rename, restore or delete snapshots, or reset (guests have no saved copies; the demo is disposable);</li>
 * <li>change account settings or a password (a guest has neither an address nor a password);</li>
 * <li>platform administration (already refused by role: a guest is never a Platform Administrator).</li>
 * </ul>
 * Ending the demo early is POST /api/v1/guest/end. Everything else that isn't the guest's own environment is refused by
 * the same ownership checks as for any account.
 */
public class GuestRestrictionFilter extends OncePerRequestFilter {

    private record Rule(String method, Pattern path) {
    }

    private static final String ENV = "/api/v1/environments/[^/]+";
    private static final List<Rule> REFUSED = List.of(
            new Rule("POST", Pattern.compile("/api/v1/environments/?")),
            new Rule("DELETE", Pattern.compile(ENV)),
            new Rule("*", Pattern.compile(ENV + "/customization(/.*)?")),
            new Rule("POST", Pattern.compile(ENV + "/snapshots")),
            new Rule("PATCH", Pattern.compile(ENV + "/snapshots/[^/]+")),
            new Rule("DELETE", Pattern.compile(ENV + "/snapshots/[^/]+")),
            new Rule("POST", Pattern.compile(ENV + "/snapshots/[^/]+/restore")),
            new Rule("POST", Pattern.compile(ENV + "/reset")),
            new Rule("POST", Pattern.compile("/api/v1/auth/password")),
            new Rule("POST", Pattern.compile("/api/v1/auth/verify-email/resend")),
            new Rule("PATCH", Pattern.compile("/api/v1/account")),
            new Rule("DELETE", Pattern.compile("/api/v1/account")),
            new Rule("*", Pattern.compile("/api/v1/admin(/.*)?")));

    /** Whether a guest is refused this request (pure; tested directly). */
    public static boolean refused(String method, String path) {
        if (path == null) return false;
        for (Rule r : REFUSED) {
            if ((r.method.equals("*") || r.method.equals(method)) && r.path.matcher(path).matches()) return true;
        }
        return false;
    }

    @Override
    protected void doFilterInternal(HttpServletRequest req, HttpServletResponse res, FilterChain chain) throws ServletException, IOException {
        var auth = SecurityContextHolder.getContext().getAuthentication();
        if (auth != null && auth.getPrincipal() instanceof PlatformPrincipal p && p.isGuest() && refused(req.getMethod(), req.getRequestURI())) {
            io.mrta.simulator.common.api.ProblemResponses.write(res, org.springframework.http.HttpStatus.FORBIDDEN, "guest_restricted",
                    "This isn't available in the guest demo. Create a free account to keep your work and use every feature.");
            return;
        }
        chain.doFilter(req, res);
    }
}
