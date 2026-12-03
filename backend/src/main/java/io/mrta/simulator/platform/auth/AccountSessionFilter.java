package io.mrta.simulator.platform.auth;

import io.mrta.simulator.platform.account.PlatformAccount;
import io.mrta.simulator.platform.account.PlatformAccountRepository;
import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import jakarta.servlet.http.HttpSession;
import java.io.IOException;
import java.time.Duration;
import java.util.List;
import java.util.Objects;
import org.springframework.security.authentication.UsernamePasswordAuthenticationToken;
import org.springframework.security.core.authority.SimpleGrantedAuthority;
import org.springframework.security.core.context.SecurityContext;
import org.springframework.security.core.context.SecurityContextHolder;
import org.springframework.security.web.context.HttpSessionSecurityContextRepository;
import org.springframework.web.filter.OncePerRequestFilter;

/**
 * Keeps a signed-in session in step with its account (at most every {@code checkInterval}):
 * <ul>
 * <li>the account was disabled or deleted, or its password was reset or changed elsewhere (session epoch moved on):
 * the session ends and the request continues signed out (401 on anything that needs a sign-in);
 * <li>the session is older than {@code maxAge} (7 days by default, counted from sign-in, however active it was), or the
 * account is a guest past its expiry: the session ends the same way. An ended session says nothing about the account
 * itself (the inactivity policy measures qualifying activity, not sessions);
 * <li>its role or display name changed (an administrator promoted it, the owner renamed it): the session's principal
 * is refreshed, so a removed Platform Administrator role stops working without a new sign-in.
 * </ul>
 * Registered inside the security filter chain, after the security context is loaded and before authorization.
 */
public class AccountSessionFilter extends OncePerRequestFilter {

    public static final String EPOCH_KEY = "MRTA_ACCOUNT_EPOCH";
    public static final String CHECKED_KEY = "MRTA_ACCOUNT_CHECKED_AT";
    /** Epoch milliseconds of the sign-in that created this session's platform authentication. */
    public static final String SIGNED_IN_AT_KEY = "MRTA_SIGNED_IN_AT";

    private final PlatformAccountRepository accounts;
    private final long checkIntervalMs;
    private final Duration maxAge;
    private final java.time.Clock clock;
    private final HttpSessionSecurityContextRepository repository = new HttpSessionSecurityContextRepository();

    public AccountSessionFilter(PlatformAccountRepository accounts, Duration checkInterval, Duration maxAge, java.time.Clock clock) {
        this.accounts = accounts;
        this.checkIntervalMs = checkInterval.toMillis();
        this.maxAge = maxAge;
        this.clock = clock;
    }

    /** Whether a session signed in at {@code signedInAtMs} has outlived {@code maxAge} at {@code now}. */
    public static boolean tooOld(Object signedInAtMs, long sessionCreatedMs, java.time.Instant now, Duration maxAge) {
        long since = signedInAtMs instanceof Long l ? l : sessionCreatedMs;
        return now.toEpochMilli() - since >= maxAge.toMillis();
    }

    @Override
    protected void doFilterInternal(HttpServletRequest req, HttpServletResponse res, FilterChain chain) throws ServletException, IOException {
        HttpSession session = req.getSession(false);
        var auth = SecurityContextHolder.getContext().getAuthentication();
        if (session != null && auth != null && auth.getPrincipal() instanceof PlatformPrincipal p) {
            Object checked = session.getAttribute(CHECKED_KEY);
            java.time.Instant instant = clock.instant();
            long now = instant.toEpochMilli();
            if (tooOld(session.getAttribute(SIGNED_IN_AT_KEY), session.getCreationTime(), instant, maxAge)) {
                session.invalidate();
                SecurityContextHolder.clearContext();
            } else if (!(checked instanceof Long t) || now - t >= checkIntervalMs) {
                PlatformAccount a = accounts.findById(p.accountId()).orElse(null);
                Object epoch = session.getAttribute(EPOCH_KEY);
                if (a == null || !a.canSignIn(instant) || !(epoch instanceof Integer e) || e != a.getSessionEpoch()) {
                    session.invalidate(); // simulated sign-ins live in the same session and end with it
                    SecurityContextHolder.clearContext();
                } else {
                    if (a.getRole() != p.role() || !Objects.equals(a.getDisplayName(), p.displayName()) || !Objects.equals(a.getEmail(), p.email())) {
                        PlatformPrincipal fresh = new PlatformPrincipal(a.getId(), a.getEmail(), a.getDisplayName(), a.getRole());
                        SecurityContext context = SecurityContextHolder.createEmptyContext();
                        context.setAuthentication(new UsernamePasswordAuthenticationToken(fresh, null,
                                List.of(new SimpleGrantedAuthority("ROLE_" + a.getRole().name()))));
                        SecurityContextHolder.setContext(context);
                        repository.saveContext(context, req, res);
                    }
                    session.setAttribute(CHECKED_KEY, now);
                }
            }
        }
        chain.doFilter(req, res);
    }
}
